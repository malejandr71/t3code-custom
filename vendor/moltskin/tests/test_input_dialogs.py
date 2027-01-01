"""Input actions report and dismiss unexpected dialogs on their own page session."""

import asyncio
from pathlib import Path

import pytest

from moltskin.browser_cli import _is_transient_error
from moltskin.client import MoltskinError
from moltskin.services.core import cdp, cdp_async
from moltskin.services.core.cdp_common import CDPError, _InputDialogs


def _event(session, dialog_type):
    return {
        "method": "Page.javascriptDialogOpening",
        "sessionId": session,
        "params": {"type": dialog_type, "message": "timeout in form"},
    }


class _Socket:
    def __init__(self, incoming):
        self.incoming = iter(incoming)
        self.sent = []
        self.read_deadline = None

    def recv_json(self):
        return next(self.incoming)

    def send_json(self, msg):
        self.sent.append(msg)


class _AsyncSocket(_Socket):
    async def recv_json(self):
        return super().recv_json()

    async def send_json(self, msg):
        super().send_json(msg)


@pytest.mark.parametrize("async_transport", [False, True])
@pytest.mark.parametrize("input_ack_first", [False, True])
def test_unexpected_modal_waits_for_dismissal_receipt(async_transport, input_ack_first):
    # Chromium can return the original input ACK either side of the dismissal ACK.
    input_ack = {"id": 1, "result": {}}
    dismiss_ack = {"id": 2, "result": {}}
    events = [_event("unrelated", "alert"), _event("own", "confirm")]
    events += [input_ack, dismiss_ack] if input_ack_first else [dismiss_ack, input_ack]
    if async_transport:
        session = cdp_async.AsyncCDPBrowserSession(Path("unused"))
        socket = _AsyncSocket(events)
    else:
        session = cdp.CDPBrowserSession.__new__(cdp.CDPBrowserSession)
        socket = _Socket(events)
    session._ws = socket
    session._next_id = 0
    session._dialogs = _InputDialogs("own")

    with pytest.raises(CDPError) as exc:
        if async_transport:
            asyncio.run(session.call("Input.dispatchKeyEvent", session_id="own"))
        else:
            session.call("Input.dispatchKeyEvent", session_id="own")

    assert exc.value.code == "UNEXPECTED_DIALOG"
    assert "confirm" in exc.value.message and "timeout in form" in exc.value.message and "已关闭" in exc.value.message
    assert not _is_transient_error(MoltskinError(exc.value.code, exc.value.message, status=exc.value.status))
    assert socket.sent[-1] == {
        "id": 2, "method": "Page.handleJavaScriptDialog", "sessionId": "own",
        "params": {"accept": False, "promptText": ""},
    }
    assert len(socket.sent) == 2


@pytest.mark.parametrize("mode, expected", [("accept", True), ("dismiss", False)])
def test_declared_prompt_retains_explicit_decision(mode, expected):
    dialogs = _InputDialogs("own", mode, "value")
    assert dialogs.reply_for(_event("another", "prompt")) is None
    assert dialogs.reply_for(_event("own", "prompt")) == {
        "accept": expected, "promptText": "value" if expected else "",
    }
    assert dialogs.handled == [{
        "type": "prompt", "message": "timeout in form", "default_prompt": "", "handled": mode,
    }]


def test_dialogs_from_one_input_wait_for_the_entire_synchronous_handler():
    dialogs = _InputDialogs("own")
    assert dialogs.reply_for(_event("own", "alert")) is not None
    deadline = dialogs.track_reply(2)
    assert dialogs.consume_recovery({"id": 2, "result": {}}, 1)
    assert dialogs.reply_for(_event("own", "confirm")) is not None
    assert dialogs.track_reply(3) == deadline
    assert dialogs.consume_recovery({"id": 1, "result": {}}, 1)
    with pytest.raises(CDPError, match="已关闭") as err:
        dialogs.consume_recovery({"id": 3, "result": {}}, 1)
    assert err.value.code == "UNEXPECTED_DIALOG"
