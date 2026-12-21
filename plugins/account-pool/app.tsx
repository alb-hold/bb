import { definePluginApp, experimental_lazy } from "@get-bb/plugin-sdk/app";
import { SubscriptionPicker } from "./subscription-picker.js";

const AccountPoolSettings = experimental_lazy(() =>
  import("./settings-section.js").then((module) => ({
    default: module.AccountPoolSettings,
  })),
);

export default definePluginApp((app) => {
  app.composer.customize({
    id: "subscription",
    scopes: ["new-thread", "thread"],
    experimental_modelPicker: SubscriptionPicker,
  });
  app.slots.settingsSection({
    id: "accounts",
    component: AccountPoolSettings,
  });
});
