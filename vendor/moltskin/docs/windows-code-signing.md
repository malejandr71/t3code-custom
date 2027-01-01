# Windows Authenticode Code Signing Guide

Unsigned Windows `.exe` installers trigger Windows Defender SmartScreen warnings ("Windows protected your PC"), which significantly reduces user trust and installation conversion.

`release/windows/build_release.ps1` has built-in fail-closed Authenticode signing and signature verification (`Get-AuthenticodeSignature`) for both `Moltskin.exe` and `Moltskin-<Version>-Setup-x64.exe`.

---

## Option 1: SignPath.io (Free for MIT Open-Source Projects)

[SignPath Foundation](https://signpath.org/) provides free Authenticode code signing certificates for open-source projects using an OSI-approved license (Moltskin is MIT) with GitHub Actions integration.

1. Apply at `https://signpath.org/` referencing `https://github.com/yushui2022/Moltskin-Browser` (MIT license).
2. Configure the SignPath project with your GitHub repository & release workflow as the trusted build origin.
3. Add the SignPath signing step after building `Moltskin.exe` / `Moltskin-<Version>-Setup-x64.exe` so artifacts are signed and re-hashed into `SHA256SUMS.txt` before uploading to GitHub Releases.

---

## Option 2: Azure Trusted Signing (~$9.99/month, Fastest SmartScreen Reputation)

Microsoft's **Azure Trusted Signing** issues short-lived Authenticode certificates backed by Microsoft's identity validation — SmartScreen trusts signed installers almost immediately.

1. Create an Azure Trusted Signing Account + Identity Validation + Certificate Profile in Azure Portal.
2. Install the Trusted Signing Client Tools (`Azure.CodeSigning.Dlib.dll`) and create `metadata.json`:
   ```json
   {
     "Endpoint": "https://eus.codesigning.azure.net/",
     "CodeSigningAccountName": "moltskin-signing",
     "CertificateProfileName": "moltskin-public-trust"
   }
   ```
3. Run the release builder with `-SigningMode azure`:
   ```powershell
   .\release\windows\build_release.ps1 `
       -RuntimeDir C:\chromium-baseline\src\out\Moltskin `
       -PythonDir C:\portable-python-3.12 `
       -Version 1.0.2 `
       -SigningMode azure `
       -AzureDlibPath C:\tools\TrustedSigning\x64\Azure.CodeSigning.Dlib.dll `
       -AzureMetadataJson C:\tools\TrustedSigning\metadata.json
   ```

---

## Option 3: Local PFX or Hardware Token (EV Certificate)

```powershell
# Using a PFX certificate (password via MOLTSKIN_PFX_PASSWORD env var):
$env:MOLTSKIN_PFX_PASSWORD = "..."
.\release\windows\build_release.ps1 -RuntimeDir ... -PythonDir ... -SigningMode pfx -PfxPath C:\certs\moltskin.pfx

# Using a certificate in the Windows Cert Store / hardware token:
.\release\windows\build_release.ps1 -RuntimeDir ... -PythonDir ... -SigningMode thumbprint -CertThumbprint "<SHA1_THUMBPRINT>"
```

All signing modes automatically verify `Get-AuthenticodeSignature` (`Status -eq 'Valid'`) and abort the build if signing fails.
