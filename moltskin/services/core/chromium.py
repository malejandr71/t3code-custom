"""Native Chromium launch settings for persistent dashboard environments."""

from __future__ import annotations

from collections.abc import Iterable
import hashlib
import json
import math
import os
import re
import stat
from pathlib import Path
from urllib.parse import urlsplit

from moltskin._platforms import current as host_platform

from moltskin._chromium.native import (
    CANVAS_READBACK_SWITCH, CAPABILITY, DOCK_BADGE_CAPABILITY, GEOLOCATION_CAPABILITY, GEOLOCATION_SPOOF_CAPABILITY,
    MEDIA_CAPTURE_CAPABILITY, PORT_SCAN_PROTECTION_CAPABILITY, PROFILE_BADGE_CAPABILITY,
    QUIT_ON_LAST_WINDOW_CLOSE_CAPABILITY, VERSION_PATTERN, WIDEVINE_CDM_PATH_CAPABILITY,
    AUDIO_NOISE_CAPABILITY, CANVAS_NOISE_CAPABILITY, CLIENT_RECTS_NOISE_CAPABILITY, HARDWARE_REPORTING_CAPABILITY, LOCALE_CAPABILITY,
    FONT_FILTER_CAPABILITY, FONT_FILTER_PROFILES_CAPABILITY, PLATFORM_CAPABILITY, SPEECH_FACTORY_ONLY_CAPABILITY, SPEECH_VOICES_CAPABILITY,
    SCREEN_METRICS_CAPABILITY, SCREEN_AVAIL_CAPABILITY,
    WEBDRIVER_CAPABILITY, WEBGL_DEBUG_INFO_CAPABILITY, WEBGL_GPU_FAMILIES_CAPABILITY, WEBGL_INFO_CAPABILITY, WEBGL_PARAMS_CAPABILITY,
    BRAND_CAPABILITY, HARDWARE_PROFILE_CAPABILITY, WEBGPU_CAPABILITY, WEBRTC_IP_CAPABILITY, WEBRTC_IPV6_RELAY_CAPABILITY,
    check_access_policies, chromium_owns_directory, cleanup_stale_chromium_lock, resolve_build,
)
from moltskin._chromium import macos_bundle

from . import config, widevine
from .security import workbench_signature


def _host_platform_family() -> str:
    return host_platform.family


def _linux_has_gpu_render_node() -> bool:
    """Return True when a Linux host exposes a DRM or NVIDIA GPU device node."""
    try:
        dri = Path("/dev/dri")
        if dri.is_dir() and any(dri.glob("renderD*")):
            return True
    except OSError:
        pass
    try:
        dev = Path("/dev")
        if any(dev.glob("nvidia[0-9]*")):
            return True
    except OSError:
        pass
    return False


def _platform_family(chromium_platform: str) -> str:
    if chromium_platform:
        return chromium_platform.split(":", 1)[0]
    return _host_platform_family()


# These options must be handled consistently by the editor, pinned-build
# validation and the real launcher. The same build can lack just one feature.
PRESET_CAPABILITIES = {
    "chromium_screen": (SCREEN_METRICS_CAPABILITY, "屏幕预设"),
    "chromium_platform": (PLATFORM_CAPABILITY, "平台预设"),
    "chromium_webgl": (WEBGL_INFO_CAPABILITY, "显卡预设"),
    "chromium_canvas_noise": (CANVAS_NOISE_CAPABILITY, "像素噪声"),
    "chromium_audio_noise": (AUDIO_NOISE_CAPABILITY, "音频噪声"),
    "chromium_hardware_concurrency": (HARDWARE_PROFILE_CAPABILITY, "硬件参数"),
    "chromium_device_memory": (HARDWARE_PROFILE_CAPABILITY, "硬件参数"),
}


def check_preset_capabilities(capabilities: frozenset[str], **options: object) -> None:
    for field, (required, label) in PRESET_CAPABILITIES.items():
        if options[field] and required not in capabilities:
            raise ValueError(f"当前内核缺少 {required} 补丁，请更新内核以使用{label}")


def ensure_bookmark_bar_preference(
    profile_dir: Path,
    *,
    enabled: bool = True,
    overwrite_existing: bool = False,
) -> bool:
    """Ensure Chromium ``Default/Preferences`` sets ``bookmark_bar.show_on_all_tabs``.

    When ``overwrite_existing=False``, leaves an already-present explicit user value untouched
    (so manually pressing Cmd/Ctrl+Shift+B to hide the bar is preserved across relaunches).
    """
    try:
        default_dir = Path(profile_dir) / "Default"
        default_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        prefs_path = default_dir / "Preferences"
        prefs: dict[str, object] = {}
        if prefs_path.is_file():
            try:
                loaded = json.loads(prefs_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    prefs = loaded
            except (OSError, ValueError):
                return False
        bm_bar = prefs.get("bookmark_bar")
        if not isinstance(bm_bar, dict):
            bm_bar = {}
            prefs["bookmark_bar"] = bm_bar
        if not overwrite_existing and "show_on_all_tabs" in bm_bar:
            return False
        if bm_bar.get("show_on_all_tabs") is bool(enabled):
            return False
        bm_bar["show_on_all_tabs"] = bool(enabled)
        tmp_path = default_dir / f".Preferences.bm.{os.getpid()}.tmp"
        tmp_path.write_text(json.dumps(prefs, ensure_ascii=False), encoding="utf-8")
        tmp_path.replace(prefs_path)
        return True
    except OSError:
        return False


def ensure_native_translate_preferences(
    profile_dir: Path,
    *,
    enabled: bool = True,
    target_lang: str = "zh-CN",
) -> bool:
    """Configure Chromium's internal Translate target preference without touching fingerprint locales.

    Only updates `translate.enabled`, `translate_recent_target`, and initial
    `translate_blocked_languages`; NEVER alters `intl.accept_languages`,
    `navigator.language`, or HTTP `Accept-Language`.
    """
    try:
        default_dir = profile_dir / "Default"
        default_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        prefs_path = default_dir / "Preferences"
        prefs: dict[str, object] = {}
        if prefs_path.is_file():
            try:
                loaded = json.loads(prefs_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    prefs = loaded
            except (OSError, ValueError):
                return False

        changed = False
        tr_section = prefs.get("translate")
        if not isinstance(tr_section, dict):
            tr_section = {}
            prefs["translate"] = tr_section
        if tr_section.get("enabled") is not bool(enabled):
            tr_section["enabled"] = bool(enabled)
            changed = True

        clean_target = str(target_lang or "zh-CN").strip() or "zh-CN"
        if enabled:
            if prefs.get("translate_recent_target") != clean_target:
                prefs["translate_recent_target"] = clean_target
                changed = True
            # Seed blocked list with only the user's native target language when absent,
            # so foreign-locale fingerprint windows (e.g. en-US) can offer translate to zh-CN
            # without polluting Accept-Language / navigator.languages.
            if "translate_blocked_languages" not in prefs:
                blocked = [clean_target]
                if clean_target.lower().startswith("zh-"):
                    blocked.append("zh")
                prefs["translate_blocked_languages"] = blocked
                changed = True

        if not changed:
            return False
        tmp_path = default_dir / f".Preferences.tr.{os.getpid()}.tmp"
        tmp_path.write_text(json.dumps(prefs, ensure_ascii=False), encoding="utf-8")
        tmp_path.replace(prefs_path)
        return True
    except OSError:
        return False


def ensure_do_not_track_preference(
    profile_dir: Path,
    *,
    mode: str = "default",
) -> bool:
    """Configure Chromium's ``enable_do_not_track`` preference when explicitly set.

    - ``"on"`` writes ``enable_do_not_track: true`` (sends ``DNT: 1`` header and sets ``navigator.doNotTrack = "1"``).
    - ``"off"`` writes ``enable_do_not_track: false`` (omits ``DNT`` header and keeps ``navigator.doNotTrack = null``).
    - ``"default"`` leaves existing profile preferences untouched.
    """
    if mode == "default":
        return False
    desired = mode == "on"
    try:
        default_dir = Path(profile_dir) / "Default"
        default_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        prefs_path = default_dir / "Preferences"
        prefs: dict[str, object] = {}
        if prefs_path.is_file():
            try:
                loaded = json.loads(prefs_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    prefs = loaded
            except (OSError, ValueError):
                return False
        if prefs.get("enable_do_not_track") is desired:
            return False
        prefs["enable_do_not_track"] = desired
        tmp_path = default_dir / f".Preferences.dnt.{os.getpid()}.tmp"
        tmp_path.write_text(json.dumps(prefs, ensure_ascii=False), encoding="utf-8")
        tmp_path.replace(prefs_path)
        return True
    except OSError:
        return False


def prepare_launch(profile_dir: Path, local_fonts: str, headless: bool, *,
                   chromium_version: str = "", chromium_user_agent: str = "",
                   proxy_server: str | None = None,
                   block_images: bool = False, open_dashboard: bool = False,
                   workbench_session: str | None = None, workbench_button_url: str = "",
                   chromium_js_heap_mb: int = 0, chromium_mute_audio: bool = False, chromium_renderer_limit: int = 0,
                   media_capture: str = "standard", geolocation: str = "standard",
                   hardware_reporting: str = "standard",
                   canvas_readback: str = "standard", webgl_debug_info: str = "standard",
                   browser_language: str = "", browser_window_size: str = "",
                   chromium_screen: str = "", chromium_platform: str = "",
                   chromium_webgl: str = "", canvas_noise_seed: int = 0,
                   client_rects_noise_seed: int = 0,
                   audio_noise_seed: int = 0,
                   hardware_concurrency: int = 0, device_memory: int = 0,
                   hardware_seed: int = 0,
                   geolocation_coords: tuple[float, float, float] | None = None,
                   webrtc_policy: str = "standard", webrtc_public_ip: str = "",
                   restore_last_session: bool = False,
                   startup_urls: Iterable[str] = (),
                   extension_dirs: Iterable[str | Path] = (),
                   dock_badge: str = "",
                   profile_label: str = "",
                   badge_color: str = "",
                   port_scan_protection: bool = True,
                   port_scan_allowlist: str = "",
                   widevine_cdm_mode: str = "off",
                   widevine_cdm_path: str = "",
                   speech_factory_only: bool = False,
                   do_not_track: str = "default",
                   gpu_mode: str = "default",
                   quit_on_last_window_close: bool = True,
                   keep_background_active: bool = False,
                   show_bookmark_bar: bool = True,
                   native_translate_enabled: bool = False,
                   native_translate_target_lang: str = "zh-CN",
                   native_translate_script_url: str = "",
                   native_translate_security_origin: str = "") -> tuple[list[str], str]:
    if not host_platform.supports_chromium:
        raise ValueError(host_platform.unsupported_chromium_message)
    if local_fonts not in ("standard", "restricted"):
        raise ValueError("未知的字体访问设置")
    if media_capture not in ("standard", "blocked"):
        raise ValueError("未知的摄像头与麦克风访问设置")
    if geolocation not in ("standard", "blocked", "auto", "custom"):
        raise ValueError("未知的地理位置访问设置")
    if webrtc_policy not in config.CHROMIUM_WEBRTC_POLICIES:
        raise ValueError("未知的 WebRTC 策略设置")
    if hardware_reporting not in ("standard", "limited"):
        raise ValueError("未知的硬件信息设置")
    if do_not_track not in config.CHROMIUM_DO_NOT_TRACK_VALUES:
        raise ValueError("未知的 Do Not Track 设置")
    if gpu_mode not in config.CHROMIUM_GPU_MODES:
        raise ValueError("未知的 GPU 硬件加速模式")
    if canvas_readback not in ("standard", "blocked") or webgl_debug_info not in ("standard", "blocked"):
        raise ValueError("未知的图形隐私设置")
    if chromium_js_heap_mb and chromium_js_heap_mb not in config.CHROMIUM_JS_HEAP_LIMITS:
        raise ValueError("不支持的 JavaScript 堆内存设置")
    if chromium_renderer_limit and chromium_renderer_limit not in config.CHROMIUM_RENDERER_LIMITS:
        raise ValueError("不支持的渲染进程数量")
    if browser_language and browser_language not in config.CHROMIUM_BROWSER_LANGUAGES:
        raise ValueError("未知的网站首选语言")
    if browser_window_size and browser_window_size not in config.CHROMIUM_BROWSER_WINDOW_SIZES:
        raise ValueError("未知的启动窗口大小")
    if chromium_screen and chromium_screen not in config.CHROMIUM_SCREEN_PRESETS:
        raise ValueError("未知的屏幕预设")
    if chromium_platform and chromium_platform not in config.CHROMIUM_PLATFORM_PRESETS:
        raise ValueError("未知的平台预设")
    if chromium_webgl and chromium_webgl not in config.CHROMIUM_WEBGL_PRESETS:
        raise ValueError("未知的显卡预设")
    if canvas_noise_seed and not 0 < canvas_noise_seed <= 0xFFFFFFFF:
        raise ValueError("Canvas 噪声种子无效")
    if client_rects_noise_seed and not 0 < client_rects_noise_seed <= 0xFFFFFFFF:
        raise ValueError("ClientRects 噪声种子无效")
    if audio_noise_seed and not 0 < audio_noise_seed <= 0xFFFFFFFF:
        raise ValueError("音频噪声种子无效")
    if hardware_concurrency and hardware_concurrency not in config.CHROMIUM_HARDWARE_CONCURRENCY_VALUES:
        raise ValueError("不支持的逻辑处理器数量")
    if device_memory and device_memory not in config.CHROMIUM_DEVICE_MEMORY_VALUES:
        raise ValueError("不支持的设备内存容量")
    if hardware_seed and not 0 < hardware_seed <= 0xFFFFFFFF:
        raise ValueError("硬件防关联种子无效")
    validated_startup_urls = config.validate_startup_urls(list(startup_urls))
    if geolocation == "auto" and geolocation_coords is None:
        geolocation = "blocked"
    if geolocation == "custom" and geolocation_coords is None:
        raise ValueError("自定义定位模式必须填写经度和纬度")
    if geolocation_coords is not None:
        lat, lon, acc = geolocation_coords
        if (not math.isfinite(lat) or not -90.0 <= lat <= 90.0
                or not math.isfinite(lon) or not -180.0 <= lon <= 180.0
                or not math.isfinite(acc) or not 0.0 < acc <= 100000.0):
            raise ValueError("地理位置经纬度或精度范围无效")
    canonical_webrtc_ip = config.validate_webrtc_public_ip(webrtc_public_ip)
    config.validate_chromium_user_agent(chromium_user_agent)
    binary, version, capabilities = resolve_build(chromium_version)
    check_access_policies(
        capabilities, media_capture, geolocation, webgl_debug_info,
        canvas_readback, hardware_reporting, webrtc_policy,
    )
    check_preset_capabilities(
        capabilities, chromium_screen=chromium_screen, chromium_platform=chromium_platform,
        chromium_webgl=chromium_webgl, chromium_canvas_noise=canvas_noise_seed,
        chromium_audio_noise=audio_noise_seed, chromium_hardware_concurrency=hardware_concurrency,
        chromium_device_memory=device_memory,
    )
    if chromium_owns_directory(profile_dir):
        raise BlockingIOError("此 Chromium 环境已被其他进程打开")
    cleanup_stale_chromium_lock(profile_dir)
    if show_bookmark_bar and not headless:
        ensure_bookmark_bar_preference(profile_dir, enabled=True, overwrite_existing=False)
    native_tr_active = bool(
        native_translate_enabled and native_translate_script_url and native_translate_security_origin
    )
    ensure_native_translate_preferences(
        profile_dir,
        enabled=native_tr_active,
        target_lang=native_translate_target_lang or "zh-CN",
    )
    ensure_do_not_track_preference(profile_dir, mode=do_not_track)
    if not headless and _host_platform_family() == "macos":
        macos_bundle.ensure_browser_app_branded(binary)
    args = [str(binary), f"--user-data-dir={profile_dir.absolute()}", "--no-first-run", "--no-default-browser-check"]
    if native_tr_active:
        args.append(f"--translate-script-url={native_translate_script_url}")
        args.append(f"--translate-security-origin={native_translate_security_origin}")
    else:
        args.append("--disable-features=Translate,TranslateUI")
    if not headless:
        # Let Chromium natively throttle occluded/background windows so opening 5–20+
        # profiles does not keep every background renderer pinned at 60fps / foreground QoS.
        # Live Viewport capture (`Emulation.setFocusEmulationEnabled` + `Page.startScreencast`)
        # elevates Chromium's per-tab CapturerCount on demand only for actively viewed windows.
        if keep_background_active or os.environ.get("MOLTSKIN_KEEP_BACKGROUND_ACTIVE", "").strip().lower() in ("1", "true", "yes"):
            args.extend(["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"])
        if (
            _host_platform_family() == "macos"
            and quit_on_last_window_close
            and QUIT_ON_LAST_WINDOW_CLOSE_CAPABILITY in capabilities
        ):
            args.append("--" + QUIT_ON_LAST_WINDOW_CLOSE_CAPABILITY)
    disable_swiftshader = os.environ.get("MOLTSKIN_DISABLE_SWIFTSHADER", "").strip().lower() in (
        "1", "true", "yes", "on",
    )
    forced_disable_gpu = False
    if gpu_mode == "disabled":
        args.append("--disable-gpu")
        forced_disable_gpu = True
    if _host_platform_family() == "linux":
        args.append("--password-store=basic")
        if (
            gpu_mode == "default"
            and not headless
            and Path("/sys/module/nouveau").is_dir()
            and not os.environ.get("MOLTSKIN_LINUX_FORCE_GPU")
        ):
            args.append("--disable-gpu")
            forced_disable_gpu = True
        if not disable_swiftshader and (forced_disable_gpu or not _linux_has_gpu_render_node()):
            # Prevent headless/CI Linux hosts without /dev/dri/renderD* from blocklisting
            # WebGL1/2 to null (Issue #135) while keeping 0005 GPU spoofing active.
            args.append("--enable-unsafe-swiftshader")
    elif forced_disable_gpu and not disable_swiftshader:
        # Keep WebGL1/2 functional under software fallback when GPU acceleration is disabled.
        args.append("--enable-unsafe-swiftshader")
    has_rich_badge = PROFILE_BADGE_CAPABILITY in capabilities
    if dock_badge and not headless and DOCK_BADGE_CAPABILITY in capabilities:
        clean_badge = re.sub(r"[\r\n\t\x00]+", " ", str(dock_badge)).strip()[:24]
        if clean_badge and (has_rich_badge or clean_badge.isascii()):
            args.append(f"--{DOCK_BADGE_CAPABILITY}={clean_badge}")
    if profile_label and not headless and has_rich_badge:
        clean_label = re.sub(r"[\r\n\t\x00]+", " ", str(profile_label)).strip()[:36]
        if clean_label:
            args.append(f"--moltskin-profile-label={clean_label}")
    if badge_color and not headless and has_rich_badge:
        clean_color = str(badge_color).strip().lstrip("#").lower()
        if clean_color in ("plain", "text") or re.fullmatch(r"[0-9a-f]{6}", clean_color):
            args.append(f"--moltskin-badge-color={clean_color}")
    if port_scan_protection and PORT_SCAN_PROTECTION_CAPABILITY in capabilities:
        allow_ports = [
            p.strip() for p in str(port_scan_allowlist or "").replace("，", ",").split(",")
            if p.strip().isdigit() and 1 <= int(p.strip()) <= 65535
        ]
        if native_translate_enabled and native_translate_security_origin:
            tr_port = urlsplit(native_translate_security_origin).port
            # Never auto-add the main control panel port (config.PORT, default 8765) to the
            # browser-wide port-scan allowlist — Native Translate runs on an isolated ephemeral port.
            if (
                tr_port
                and 1 <= int(tr_port) <= 65535
                and int(tr_port) != int(config.PORT)
                and str(tr_port) not in allow_ports
            ):
                allow_ports.append(str(tr_port))
        if allow_ports:
            args.append(f"--{PORT_SCAN_PROTECTION_CAPABILITY}={','.join(allow_ports)}")
        else:
            args.append(f"--{PORT_SCAN_PROTECTION_CAPABILITY}=1")
    if WIDEVINE_CDM_PATH_CAPABILITY in capabilities:
        cdm_dir, _, _ = widevine.resolve_cdm_dir(
            mode=widevine_cdm_mode,
            custom_path=widevine_cdm_path,
        )
        if cdm_dir is not None:
            args.append(f"--{WIDEVINE_CDM_PATH_CAPABILITY}={cdm_dir}")
    brand_versions = _brand_versions(chromium_user_agent, version)
    if brand_versions and BRAND_CAPABILITY in capabilities:
        args.append("--moltskin-brand=chrome")
        args.append("--moltskin-brand-version=" + brand_versions[0])
        args.append("--moltskin-brand-full-version=" + brand_versions[1])
    if proxy_server:
        args.append(f"--proxy-server={proxy_server}")
    webrtc_handling_policy = ""
    if webrtc_policy == "local":
        # Explicit opt-in to Chromium's default real local/public interfaces, even with a proxy.
        webrtc_handling_policy = ""
    elif webrtc_policy in ("proxy", "disabled"):
        # Do not let WebRTC bypass the profile proxy with direct UDP/STUN.
        webrtc_handling_policy = "disable_non_proxied_udp"
    elif webrtc_policy == "forward":
        # Forward real WebRTC without synthesized srflx candidates: stay proxy-bound when a proxy
        # is attached (TCP/TURN-TCP through proxy) or restrict to the default public interface on direct links.
        webrtc_handling_policy = "disable_non_proxied_udp" if proxy_server else "default_public_interface_only"
    elif proxy_server:
        # standard + proxy keeps leak-safe default protection.
        webrtc_handling_policy = "disable_non_proxied_udp"
    if webrtc_handling_policy:
        # The chrome policy switch is the one that actually reaches the
        # PeerConnection manager; the force switch covers embedders/tests.
        args.append(f"--force-webrtc-ip-handling-policy={webrtc_handling_policy}")
        args.append(f"--webrtc-ip-handling-policy={webrtc_handling_policy}")
    if webrtc_policy == "proxy" and canonical_webrtc_ip:
        if ":" in canonical_webrtc_ip and WEBRTC_IPV6_RELAY_CAPABILITY not in capabilities:
            raise ValueError("当前内核不支持 IPv6 WebRTC 中继保护，请更新内核")
        args.append(f"--{WEBRTC_IP_CAPABILITY}={canonical_webrtc_ip}")
    if not 1 <= config.PORT <= 65535:
        raise ValueError("控制台端口须在 1 到 65535 之间")
    if config.PORT != 8765:
        args.append(f"--moltskin-panel-port={config.PORT}")
    if local_fonts == "restricted":
        args.append("--" + CAPABILITY)
    if media_capture == "blocked":
        args.append("--" + MEDIA_CAPTURE_CAPABILITY)
    if geolocation == "blocked":
        args.append("--" + GEOLOCATION_CAPABILITY)
    elif geolocation in ("auto", "custom") and geolocation_coords is not None:
        lat, lon, acc = geolocation_coords
        args.append(f"--{GEOLOCATION_SPOOF_CAPABILITY}={lat:.6f},{lon:.6f},{acc:.1f}")
    if hardware_reporting == "limited":
        args.append("--" + HARDWARE_REPORTING_CAPABILITY)
    target_family = _platform_family(chromium_platform)
    cross_os = target_family != _host_platform_family()
    eff_cores = 0 if hardware_reporting == "limited" else hardware_concurrency
    eff_mem = 0 if hardware_reporting == "limited" else device_memory
    if HARDWARE_PROFILE_CAPABILITY in capabilities and hardware_reporting != "limited":
        from . import chromium_presets as _cp

        host_cap = _cp._host_hardware_capacity()
        if not eff_cores:
            chip_label = chromium_webgl.partition("|")[0] if chromium_webgl else ""
            if chip_label in _APPLE_SILICON_DEFAULT_CORES:
                eff_cores = _APPLE_SILICON_DEFAULT_CORES[chip_label]
            elif cross_os or target_family in ("android", "ios"):
                eff_cores = 6 if target_family == "ios" else 8
                if host_cap is not None and 0 < host_cap[0] < 4:
                    eff_cores = min(eff_cores, max(4, host_cap[0] * 2))
        if not eff_mem and (cross_os or target_family in ("android", "ios")):
            eff_mem = 4 if target_family == "ios" else 8
            if host_cap is not None and 0.0 < host_cap[1] <= 4.5:
                eff_mem = min(eff_mem, 4)
    if eff_cores:
        args.append(f"--moltskin-hardware-concurrency={eff_cores}")
    if eff_mem:
        args.append(f"--moltskin-device-memory={eff_mem}")
    effective_hardware_seed = hardware_seed
    if not effective_hardware_seed and profile_dir.name.startswith("pf_"):
        effective_hardware_seed = _noise_seed("hardware", profile_dir.name)
    if effective_hardware_seed and HARDWARE_PROFILE_CAPABILITY in capabilities:
        args.append(f"--moltskin-hardware-seed={effective_hardware_seed}")
    if canvas_readback == "blocked":
        args.append("--" + CANVAS_READBACK_SWITCH)
    if webgl_debug_info == "blocked":
        args.append("--" + WEBGL_DEBUG_INFO_CAPABILITY)
    # Keep navigator.webdriver false even if an automation client enables CDP.
    args.append("--" + WEBDRIVER_CAPABILITY)
    if chromium_js_heap_mb:
        args.append(f"--js-flags=--max-old-space-size={chromium_js_heap_mb}")
    if chromium_mute_audio:
        args.append("--mute-audio")
    if chromium_renderer_limit:
        args.append(f"--renderer-process-limit={chromium_renderer_limit}")
    blink_settings: list[str] = []
    if block_images:
        blink_settings.append("imagesEnabled=false")
    if target_family in ("android", "ios"):
        args.extend(["--touch-events=enabled", "--enable-viewport"])
        blink_settings.extend([
            "primaryPointerType=2",
            "availablePointerTypes=2",
            "primaryHoverType=1",
            "availableHoverTypes=1",
        ])
    elif cross_os and target_family == "macos":
        # Real MacBooks never expose touchscreen / coarse pointer capability.
        args.append("--touch-events=disabled")
        blink_settings.extend([
            "primaryPointerType=4",
            "availablePointerTypes=4",
            "primaryHoverType=2",
            "availableHoverTypes=2",
        ])
    if blink_settings:
        args.append("--blink-settings=" + ",".join(blink_settings))
    if browser_language:
        accept_lang = browser_language
        if "-" in browser_language:
            base_lang = browser_language.split("-", 1)[0]
            if base_lang and base_lang != browser_language:
                accept_lang = f"{browser_language},{base_lang}"
        args.append(f"--accept-lang={accept_lang}")
        if LOCALE_CAPABILITY in capabilities:
            args.append(f"--{LOCALE_CAPABILITY}={browser_language}")
    if (target_family == "windows" and (cross_os or browser_language) and
            SPEECH_VOICES_CAPABILITY in capabilities):
        # Synthesize Windows speech voices on cross-OS profiles (defaulting to
        # en-US so macOS/Linux host voices never leak) and on same-OS Windows
        # profiles with an explicit browser_language (preventing e.g. a zh-CN
        # host from leaking Microsoft Huihui/Kangkang on an en-US profile).
        args.append(f"--{SPEECH_VOICES_CAPABILITY}={browser_language or 'en-US'}")
    if speech_factory_only and SPEECH_FACTORY_ONLY_CAPABILITY in capabilities:
        args.append("--" + SPEECH_FACTORY_ONLY_CAPABILITY)
    eff_user_agent = chromium_user_agent
    if not eff_user_agent and (cross_os or target_family in ("android", "ios")) and brand_versions:
        eff_user_agent = _default_target_reduced_ua(target_family, brand_versions[0]) or ""
    skip_redundant_ua = bool(
        eff_user_agent
        and not chromium_platform
        and brand_versions
        and BRAND_CAPABILITY in capabilities
        and eff_user_agent == _default_host_reduced_ua(brand_versions[0])
    )
    if eff_user_agent and not skip_redundant_ua:
        args.append(f"--user-agent={eff_user_agent}")
    effective_window_size = browser_window_size
    screen_avail: str | None = None
    if chromium_screen:
        screen_value = chromium_screen
        if "|" not in screen_value and SCREEN_AVAIL_CAPABILITY in capabilities:
            avail_map = config.CHROMIUM_SCREEN_AVAIL.get(
                target_family,
                config.CHROMIUM_SCREEN_AVAIL["windows"],
            )
            screen_avail = avail_map.get(screen_value)
            if screen_avail:
                screen_value += "|" + screen_avail
        elif "|" in screen_value:
            screen_avail = screen_value.split("|", 1)[1]
        if effective_window_size and "x" in effective_window_size and screen_avail and "x" in screen_avail:
            try:
                win_w, win_h = (int(x) for x in effective_window_size.split("x", 1))
                avail_w, avail_h = (int(x) for x in screen_avail.split("x", 1))
                clamped_w = min(win_w, avail_w)
                clamped_h = min(win_h, avail_h)
                if (clamped_w, clamped_h) != (win_w, win_h):
                    effective_window_size = f"{clamped_w}x{clamped_h}"
            except ValueError:
                pass
        if effective_window_size:
            args.append("--window-size=" + effective_window_size.replace("x", ","))
        args.append("--" + SCREEN_METRICS_CAPABILITY + "=" + screen_value)
        # On v118+ kernels (where LocalFrame::DevicePixelRatio strips host_dsf via
        # WindowToViewportScalar without double-multiplying), align Chromium's compositor
        # & Blink LayoutZoomFactor / CoreText subpixel quantization to the spoofed DPR
        # so devicePixelRatio never contradicts actual subpixel layout on FingerprintJS Pro.
        if SPEECH_FACTORY_ONLY_CAPABILITY in capabilities and "@" in chromium_screen:
            dpr_token = chromium_screen.split("@", 1)[1].split("|", 1)[0].strip()
            try:
                dpr_num = float(dpr_token)
            except ValueError:
                dpr_num = 0.0
            if 0.5 <= dpr_num <= 4.0:
                args.append(f"--force-device-scale-factor={dpr_token}")
    elif effective_window_size:
        args.append("--window-size=" + effective_window_size.replace("x", ","))
    if chromium_platform:
        args.append("--" + PLATFORM_CAPABILITY + "=" + chromium_platform)
    if FONT_FILTER_CAPABILITY in capabilities:
        if cross_os and target_family == "windows":
            args.append("--" + FONT_FILTER_CAPABILITY + "=windows")
        elif FONT_FILTER_PROFILES_CAPABILITY in capabilities:
            if target_family in ("windows", "macos", "linux", "android", "ios") and (
                cross_os or local_fonts == "restricted"
            ):
                args.append(f"--{FONT_FILTER_CAPABILITY}={target_family}")
    if chromium_webgl:
        _, vendor, renderer = chromium_webgl.split("|", 2)
        args.append("--moltskin-webgl-vendor=" + vendor)
        args.append("--moltskin-webgl-renderer=" + renderer)
        webgpu = _webgpu_profile(chromium_webgl)
        if webgpu and WEBGPU_CAPABILITY in capabilities:
            vendor_id, architecture, _label = webgpu
            args.append("--moltskin-webgpu-vendor=" + vendor_id)
            args.append("--moltskin-webgpu-architecture=" + architecture)
            # Keep adapter.info.device / description empty like stock Chromium 159
            # (W3C WebGPU privacy reduction) instead of emitting non-standard strings.
        if WEBGL_PARAMS_CAPABILITY in capabilities:
            webgl_profile = _webgl_profile_family(target_family, chromium_webgl)
            if webgl_profile:
                if WEBGL_GPU_FAMILIES_CAPABILITY in capabilities:
                    args.append("--moltskin-webgl-profile=" + webgl_profile)
                elif cross_os and target_family == "windows":
                    args.append("--moltskin-webgl-profile=windows")
    elif cross_os:
        # Cross-OS profiles without an explicit chromium_webgl must still mask
        # WebGL/WebGPU so the host GPU (D3D11 / Metal / Mesa) never leaks.
        plat_arch = chromium_platform.split(":")[2] if chromium_platform.count(":") >= 2 else ""
        default_gpu = _default_cross_os_gpu(target_family, plat_arch)
        if default_gpu is not None:
            vendor, renderer, gpu_vendor, gpu_arch, gl_profile = default_gpu
            if WEBGL_INFO_CAPABILITY in capabilities:
                args.append("--moltskin-webgl-vendor=" + vendor)
                args.append("--moltskin-webgl-renderer=" + renderer)
            if WEBGPU_CAPABILITY in capabilities:
                args.append("--moltskin-webgpu-vendor=" + gpu_vendor)
                args.append("--moltskin-webgpu-architecture=" + gpu_arch)
            if gl_profile:
                if WEBGL_GPU_FAMILIES_CAPABILITY in capabilities:
                    args.append("--moltskin-webgl-profile=" + gl_profile)
                elif WEBGL_PARAMS_CAPABILITY in capabilities and target_family == "windows":
                    args.append("--moltskin-webgl-profile=windows")
    if canvas_noise_seed:
        args.append(f"--{CANVAS_NOISE_CAPABILITY}={canvas_noise_seed}")
    effective_rects_seed = client_rects_noise_seed or canvas_noise_seed
    if effective_rects_seed and CLIENT_RECTS_NOISE_CAPABILITY in capabilities:
        args.append(f"--{CLIENT_RECTS_NOISE_CAPABILITY}={effective_rects_seed}")
    if audio_noise_seed:
        args.append(f"--{AUDIO_NOISE_CAPABILITY}={audio_noise_seed}")
    resolved_extensions: list[str] = []
    for ext_dir in extension_dirs:
        ext_path = Path(ext_dir).resolve()
        if not ext_path.is_dir() or not (ext_path / "manifest.json").is_file():
            raise ValueError("扩展目录不存在或缺少 manifest.json")
        ext_str = str(ext_path)
        if any(ch in ext_str for ch in (",", "\r", "\n", "\x00")):
            raise ValueError("扩展目录路径包含 Chromium 不支持的分隔字符")
        resolved_extensions.append(ext_str)
    if resolved_extensions:
        args.append("--load-extension=" + ",".join(resolved_extensions))
    # Bind a private loopback DevTools listener writing DevToolsActivePort inside profile_dir (0700).
    args.append("--remote-debugging-port=0")
    if not restore_last_session:
        args.append("--hide-crash-restore-bubble")
    if headless:
        args.append("--headless")
    if workbench_button_url:
        args.append("--moltskin-workbench-url=" + workbench_button_url)
    if restore_last_session:
        args.append("--restore-last-session")
    elif validated_startup_urls:
        args.extend(validated_startup_urls)
    elif workbench_session:
        args.append(workbench_button_url or workbench_url(workbench_session))
    else:
        args.append(config.local_dashboard_url() if open_dashboard else "about:blank")
    return args, version


def workbench_url(session_id: str) -> str:
    signature = workbench_signature(session_id)
    return f"http://127.0.0.1:{config.PORT}/workbench/{session_id}/{signature}"


def _default_target_reduced_ua(target_family: str, reduced_version: str) -> str | None:
    """Return Chrome's default reduced UA for a target OS family and version."""
    if target_family == "macos":
        os_token = "Macintosh; Intel Mac OS X 10_15_7"
    elif target_family == "windows":
        os_token = "Windows NT 10.0; Win64; x64"
    elif target_family == "linux":
        os_token = "X11; Linux x86_64"
    elif target_family == "android":
        return (
            f"Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 "
            f"(KHTML, like Gecko) Chrome/{reduced_version} Mobile Safari/537.36"
        )
    elif target_family == "ios":
        return (
            f"Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 "
            f"(KHTML, like Gecko) CriOS/{reduced_version} Mobile/15E148 Safari/604.1"
        )
    else:
        return None
    return (
        f"Mozilla/5.0 ({os_token}) AppleWebKit/537.36 "
        f"(KHTML, like Gecko) Chrome/{reduced_version} Safari/537.36"
    )


def _default_host_reduced_ua(reduced_version: str) -> str | None:
    """Return Chrome's default reduced UA for the current host OS and version."""
    return _default_target_reduced_ua(_host_platform_family(), reduced_version)


_APPLE_SILICON_DEFAULT_CORES: dict[str, int] = {
    "Apple M1": 8,
    "Apple M1 Pro": 10,
    "Apple M1 Max": 10,
    "Apple M2": 8,
    "Apple M2 Pro": 10,
    "Apple M2 Max": 12,
    "Apple M3": 8,
    "Apple M3 Pro": 12,
    "Apple M3 Max": 14,
    "Apple M4": 10,
    "Apple M4 Pro": 12,
    "Apple M4 Max": 14,
    "Apple M5": 10,
    "Apple M5 Pro": 14,
    "Apple M5 Max": 16,
}


def _default_cross_os_gpu(
    target_family: str,
    target_arch: str = "",
) -> tuple[str, str, str, str, str] | None:
    """Return (webgl_vendor, webgl_renderer, webgpu_vendor, webgpu_arch, webgl_profile)."""
    if target_family == "linux":
        return (
            "Google Inc. (Intel)",
            "ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)",
            "intel",
            "gen-9",
            "linux-mesa",
        )
    if target_family == "windows":
        return (
            "Google Inc. (Intel)",
            "ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)",
            "intel",
            "gen-9",
            "windows-intel",
        )
    if target_family == "macos":
        if target_arch == "x86_64":
            return (
                "Google Inc. (Intel)",
                "ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics OpenGL Engine, OpenGL 4.1)",
                "intel",
                "gen-9",
                "macos-apple",
            )
        return (
            "Google Inc. (Apple)",
            "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
            "apple",
            "metal-3",
            "macos-apple",
        )
    if target_family == "android":
        return ("ARM", "Mali-G715", "arm", "valhall", "android-mali")
    if target_family == "ios":
        return ("Apple Inc.", "Apple GPU", "apple", "metal-3", "ios-apple")
    return None


_AUTO_KERNEL_UA_RE = re.compile(r"\b(Chrome|CriOS)/(156|158|159)\.0\.0\.0\b")


def sync_auto_kernel_user_agent(user_agent: str, launched_version: str) -> str:
    """Keep auto-generated reduced UAs aligned with the launched kernel major after upgrades."""
    if not user_agent or not launched_version:
        return user_agent
    launched_major = launched_version.split(".", 1)[0]
    if not launched_major.isdigit():
        return user_agent

    def _replace(match: re.Match[str]) -> str:
        token, ua_major = match.group(1), match.group(2)
        if ua_major == launched_major:
            return match.group(0)
        return f"{token}/{launched_major}.0.0.0"

    return _AUTO_KERNEL_UA_RE.sub(_replace, user_agent, count=1)


def _brand_versions(user_agent: str, fallback: str) -> tuple[str, str] | None:
    """Return reduced UA and full Chrome versions only for Chrome-like UAs."""
    if user_agent:
        match = re.search(r"(?:Chrome|Chromium|CriOS)/([0-9]+(?:\.[0-9]+)*)", user_agent)
        if not match:
            return None
        parts = match.group(1).split(".")
        while len(parts) < 4:
            parts.append("0")
        version = ".".join(parts[:4])
        if (re.fullmatch(r"[0-9]+(?:\.[0-9]+){3}", fallback)
                and parts[0] == fallback.split(".", 1)[0]
                and parts[1:4] == ["0", "0", "0"]):
            return version, fallback
        return version, version
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){1,3}", fallback):
        return None
    return fallback.split(".", 1)[0] + ".0.0.0", fallback


def _webgpu_profile(webgl_preset: str) -> tuple[str, str, str] | None:
    if not webgl_preset:
        return None
    label, vendor, renderer = webgl_preset.split("|", 2)
    lower = (vendor + " " + renderer + " " + label).lower()
    if "nvidia" in lower:
        vendor_id = "nvidia"
        if re.search(r"\brtx\s*50\d{2}\b", lower):
            architecture = "blackwell"
        elif re.search(r"\brtx\s*40\d{2}\b", lower):
            architecture = "ada-lovelace"
        elif re.search(r"\b(?:rtx\s*20\d{2}|gtx\s*16\d{2})\b", lower):
            architecture = "turing"
        else:
            architecture = "ampere"
    elif "amd" in lower or "radeon" in lower:
        vendor_id = "amd"
        architecture = "rdna-3" if re.search(r"\b(?:rx\s*7\d{3}|780m)\b", lower) else "rdna-2"
    elif "qualcomm" in lower or "adreno" in lower:
        vendor_id = "qualcomm"
        architecture = "adreno-7xx"
    elif "mali" in lower or "arm" in lower:
        vendor_id = "arm"
        architecture = "valhall"
    elif "intel" in lower:
        vendor_id = "intel"
        if "arc" in lower:
            architecture = "xe-lpg"
        elif re.search(r"\buhd\s*(?:graphics\s*)?6\d{2}\b", lower):
            architecture = "gen-9"
        else:
            architecture = "gen-12lp"
    elif "apple" in lower:
        vendor_id, architecture = "apple", "metal-3"
    else:
        vendor_id, architecture = "google", "swiftshader"
    return vendor_id, architecture, label


def _webgl_profile_family(target_family: str, webgl_preset: str) -> str | None:
    """Map explicit GPU backend (then target OS family) to a C++ 0005 hardware profile."""
    lower = webgl_preset.lower()
    if target_family == "ios":
        return "ios-apple"
    if "direct3d11" in lower or "d3d11" in lower:
        if any(token in lower for token in ("nvidia", "geforce", "rtx", "gtx")):
            return "windows-nvidia"
        if any(token in lower for token in ("amd", "radeon")):
            return "windows-amd"
        if "intel" in lower:
            return "windows-intel"
        return "windows"
    if "angle metal renderer: apple m" in lower:
        return "macos-apple"
    if "adreno" in lower:
        return "android-adreno"
    if "mali-" in lower:
        return "android-mali"
    if "apple gpu" in lower and "angle" not in lower:
        return "ios-apple"
    if target_family == "windows":
        if any(token in lower for token in ("nvidia", "geforce", "rtx", "gtx")):
            return "windows-nvidia"
        if any(token in lower for token in ("amd", "radeon")):
            return "windows-amd"
        if "intel" in lower:
            return "windows-intel"
        return "windows"
    if target_family == "macos":
        return "macos-apple"
    if target_family == "linux":
        return "linux-mesa"
    if target_family == "android":
        if "mali" in lower or "arm" in lower:
            return "android-mali"
        return "android-adreno"
    if target_family == "ios":
        return "ios-apple"
    return None


_DEVICE_NOISE_SALT_CACHE: tuple[Path, str] | None = None


def device_noise_salt() -> str:
    """Return a persistent per-install 128-bit cryptographic salt stored in DATA_DIR.

    Ensures two different devices/users never share identical Canvas, Audio,
    ClientRects, or Hardware anti-correlation seeds even when using default
    starter profile IDs (e.g. `pf_starter_soc_01`), while remaining 100% stable
    across restarts on the same installation.
    """
    global _DEVICE_NOISE_SALT_CACHE
    salt_path = (config.DATA_DIR / "device_noise.salt").resolve()
    if _DEVICE_NOISE_SALT_CACHE is not None:
        cached_path, cached_val = _DEVICE_NOISE_SALT_CACHE
        if cached_path == salt_path and salt_path.is_file():
            return cached_val

    try:
        raw = salt_path.read_text(encoding="utf-8").strip()
        if len(raw) >= 16:
            _DEVICE_NOISE_SALT_CACHE = (salt_path, raw)
            return raw
    except FileNotFoundError:
        pass
    except OSError:
        pass

    fresh = os.urandom(16).hex()
    try:
        salt_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(salt_path, flags, 0o600)
        try:
            os.write(fd, (fresh + "\n").encode("ascii"))
        finally:
            os.close(fd)
        _DEVICE_NOISE_SALT_CACHE = (salt_path, fresh)
        return fresh
    except FileExistsError:
        try:
            existing = salt_path.read_text(encoding="utf-8").strip()
            if existing:
                _DEVICE_NOISE_SALT_CACHE = (salt_path, existing)
                return existing
        except OSError:
            pass
    except OSError:
        pass

    _DEVICE_NOISE_SALT_CACHE = (salt_path, fresh)
    return fresh


def _noise_seed(scope: str, profile_id: str) -> int:
    salt = device_noise_salt()
    digest = hashlib.sha256(f"moltskin-{scope}-noise:{salt}:{profile_id}".encode()).digest()
    return int.from_bytes(digest[:4], "big") or 1


def canvas_noise_seed(profile_id: str) -> int:
    """Stable per-profile seed; a new profile id produces a new noise pattern."""
    return _noise_seed("canvas", profile_id)


def client_rects_noise_seed(profile_id: str) -> int:
    """Independent per-profile seed for sub-pixel ClientRects & TextMetrics."""
    return _noise_seed("client-rects", profile_id)


def audio_noise_seed(profile_id: str) -> int:
    return _noise_seed("audio", profile_id)


def check_profile_version(profile_dir: Path, version: str, last_launched: str | None) -> None:
    """A newer Chromium major may already have upgraded files in this data directory."""
    versions = [last_launched] if last_launched else []
    marker_path = profile_dir / "Last Version"
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        # Windows has no O_NOFOLLOW: refuse reparse points before opening so a
        # planted link cannot make the launcher read an unrelated file.
        if not hasattr(os, "O_NOFOLLOW") and not stat.S_ISREG(os.lstat(marker_path).st_mode):
            raise ValueError("无法读取此环境的 Chromium 数据版本。")
        fd = os.open(marker_path, flags)
    except FileNotFoundError:
        pass
    else:
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("无法读取此环境的 Chromium 数据版本。")
            marker = handle.read(65)
            if len(marker) > 64:
                raise ValueError("此环境的 Chromium 数据版本格式异常。")
            versions.append(marker.decode("ascii").strip())
    for previous in versions:
        if not re.fullmatch(rf"(?:{VERSION_PATTERN}|\d+\.\d+\.\d+)(?:-[A-Za-z0-9.]+)?", previous):
            raise ValueError("此环境的 Chromium 数据版本格式异常。")
        base_previous = previous.partition("-")[0]
        if int(base_previous.partition(".")[0]) > int(version.partition(".")[0]):
            raise ValueError(f"此环境已使用 Chromium {previous}，请选择同一主版本或更高版本。"
                             "测试旧内核时请新建环境。")


def launch_environment(browser_timezone: str, *, google_api_key: str = "") -> dict[str, str] | None:
    env: dict[str, str] | None = None
    if browser_timezone:
        if not config.valid_browser_timezone(browser_timezone):
            raise ValueError("未知的浏览器时区")
        # Each window owns a Chromium process tree. The manager and other windows retain their TZ.
        env = host_platform.launch_environment(browser_timezone)
    clean_key = str(google_api_key or "").strip()
    if clean_key:
        env = dict(os.environ) if env is None else dict(env)
        env["GOOGLE_API_KEY"] = clean_key
    return env


def owns_lock(profile_dir: Path, pid: int) -> bool:
    return host_platform.owns_lock(profile_dir, pid)


def matches_process(profile_dir: Path, pid: int) -> bool:
    """A persisted PID or a leftover SingletonLock alone cannot identify a browser."""
    return host_platform.matches_process(profile_dir, pid)


def hardware_seed(profile_id: str) -> int:
    return _noise_seed("hardware", profile_id)
