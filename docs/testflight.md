# Internal TestFlight

The native app target and shared scheme are both **Blipp**. XcodeGen generates `Blipp.xcodeproj` and its shared scheme from `project.yml`. The bundle identifier is `com.blipp.recorder`, the marketing version is `0.1.0`, and the app targets **iOS 17.0 or newer**. The runner uses an iOS 26 or newer SDK for upload. The SDK requirement is independent of the app's minimum iOS version.

## One-time Apple setup

1. Enroll in the Apple Developer Program. In **Certificates, Identifiers & Profiles → Identifiers**, register the explicit App ID `com.blipp.recorder` under your team. If Apple says that ID is unavailable, choose a unique one and update both `project.yml` and the bundle-ID checks and export mapping in the workflow before proceeding.
2. In **App Store Connect → Apps**, create an iOS app record with that App ID and a SKU of your choice. Accept any outstanding Apple agreements that prevent distribution.
3. Create an **Apple Distribution** certificate for the same team from a CSR. Export the certificate **with its private key** as a password-protected `.p12`. On macOS, export the identity from Keychain Access. In **Profiles**, create an **App Store Connect** distribution profile for the explicit App ID and select the matching distribution certificate. Download the `.mobileprovision` file. The iPhone does not need to be registered as a device for TestFlight.
4. In **App Store Connect → Users and Access → Integrations → App Store Connect API**, an authorized admin creates a **Team Key** with a role that can upload builds, such as Developer. If API access has never been enabled, the Account Holder requests access first. Record the **Key ID** and **Issuer ID**, and download the `.p8` when Apple offers it. Apple only lets you download that private key once.

## GitHub Actions secrets

Go to **Settings → Secrets and variables → Actions → New repository secret** for this repo. Keep the source files and their encoded contents private.

| Secret | Value |
|---|---|
| `APPLE_TEAM_ID` | The Apple Developer team ID from Membership details. |
| `IOS_DISTRIBUTION_P12_BASE64` | Base64 of the distribution `.p12` containing the private key. |
| `IOS_DISTRIBUTION_P12_PASSWORD` | The password chosen when exporting the `.p12`. |
| `IOS_APP_STORE_PROFILE_BASE64` | Base64 of the App Store Connect `.mobileprovision`. |
| `ASC_API_KEY_ID` | App Store Connect team API Key ID. |
| `ASC_API_ISSUER_ID` | Issuer ID for that team API key. |
| `ASC_API_PRIVATE_KEY_BASE64` | Base64 of the team's `.p8` API private key. |

With GitHub CLI authenticated locally, stream binary files directly into each secret without printing the encoded values. This works on Fedora and macOS. Run from the repository or specify it with `--repo`.

```bash
base64 < distribution.p12 | tr -d '\n' | gh secret set IOS_DISTRIBUTION_P12_BASE64
base64 < Blipp.mobileprovision | tr -d '\n' | gh secret set IOS_APP_STORE_PROFILE_BASE64
base64 < AuthKey_YOUR_KEY_ID.p8 | tr -d '\n' | gh secret set ASC_API_PRIVATE_KEY_BASE64
```

Use the GitHub secret form for the remaining values. Renew the profile or distribution certificate before it expires, and update both signing secrets when the identity changes.

## Run and install

1. Once the workflow is on GitHub `main`, open **Actions → iOS TestFlight → Run workflow**. Select `main` and choose **verify** first. This generates the project, checks the shared scheme, and compiles a Release device build without signing or secret access.
2. After adding the secrets, use the same menu and choose **upload** on `main`. The workflow signs the archive with the supplied distribution identity and exports it directly to App Store Connect marked **TestFlight Internal Only**. The build number is the GitHub run number plus its attempt number. If the upload finishes ambiguously, check App Store Connect before rerunning. The build cannot be promoted to external TestFlight or App Store release.
3. In **App Store Connect → Apps → Blipp → TestFlight**, wait for Apple to finish processing the build and resolve any compliance prompts. Create an **Internal Testing** group, add the build, and add your Apple Account as an internal tester. The account must already be an eligible App Store Connect user with access to the app.
4. On your **iPhone 11**, install **TestFlight** from the App Store and use the invited Apple Account. Open the invitation, tap **View in TestFlight**, and tap **Install**. The phone needs iOS 17 or newer and must meet the installed TestFlight app's own requirements. A Mac is unnecessary for this installation step.
5. Open Blipp and allow camera and microphone access. Run the [recorder device checks](recorder.md#physical-device-checks). The native build currently tests local recording, editing, and rendering. The desktop publishing flow does not ship as part of this iOS app.

Blipp currently declares that it does not use non-exempt encryption. Reassess this declaration if app capabilities change.

[Apple · Upload builds](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) · [Apple · Add internal testers](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) · [Apple · App Store Connect API keys](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)
