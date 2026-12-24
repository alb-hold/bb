import { TooltipProvider } from "@bb/shared-ui/tooltip";
import { MobileAppUpdateBanner } from "@/components/promptbox/banner/MobileAppUpdateBanner";
import {
  BbUpdatesCard,
  MobileAppUpdateRow,
} from "@/components/settings/UpdatesSettingsSection";
import type { MobileAppInstall } from "@/lib/native-shell/mobile-app-update";

export default { title: "settings/Mobile app update" };

const OUTDATED_IOS: MobileAppInstall = {
  platform: "ios",
  label: "0.39.0",
  androidVersionCode: null,
  downloadUrl: "https://testflight.apple.com/join/T9MayTMb",
  updateNeeded: true,
};

const ANDROID: MobileAppInstall = {
  platform: "android",
  label: "0.39.0 (build 400)",
  androidVersionCode: 400,
  downloadUrl:
    "https://github.com/get-bb/bb/releases/download/android-testing/bb-android.apk",
  updateNeeded: false,
};

const ANDROID_RELEASE = {
  version: "0.41.0",
  versionCode: 412,
  size: 80 * 1024 * 1024,
  sha256: "a".repeat(64),
  updatedAt: "2026-12-07T03:00:00.000Z",
};

export const UpdatesRows = () => (
  <TooltipProvider>
    <div className="max-w-2xl space-y-6 p-6">
      <BbUpdatesCard>
        <MobileAppUpdateRow
          install={OUTDATED_IOS}
          androidRelease={null}
          checkingAndroidRelease={false}
        />
      </BbUpdatesCard>
      <BbUpdatesCard>
        <MobileAppUpdateRow
          install={ANDROID}
          androidRelease={ANDROID_RELEASE}
          checkingAndroidRelease={false}
        />
      </BbUpdatesCard>
      <BbUpdatesCard>
        <MobileAppUpdateRow
          install={{
            ...ANDROID,
            label: "0.41.0 (build 412)",
            androidVersionCode: 412,
          }}
          androidRelease={ANDROID_RELEASE}
          checkingAndroidRelease={false}
        />
      </BbUpdatesCard>
    </div>
  </TooltipProvider>
);

export const ComposerBanner = () => (
  <div className="max-w-xl p-6">
    <MobileAppUpdateBanner install={OUTDATED_IOS} />
  </div>
);
