import type { EnabledLocale } from "../packages/core/locale-contract";
import { staffDestinationArea } from "../packages/core/portal-routes";

const copy = {
  "zh-CN": {
    admin: { title: "管理后台登录", description: "使用已获管理后台权限的账号登录。" },
    warehouse: { title: "仓库工作台登录", description: "使用已获仓库工作台权限的账号登录。" },
    general: { title: "内部工作区登录", description: "登录后按账号权限进入管理后台或仓库工作台。" },
    form: {
      email: "登录邮箱", password: "密码", otp: "验证器动态码", recovery: "一次性恢复码",
      withOtp: "密码与验证器登录", withRecovery: "密码与恢复码登录",
      switchToRecovery: "无法使用验证器？改用一次性恢复码", switchToOtp: "改用验证器动态码",
      recoveryHelp: "输入或粘贴激活时保存的 12 位恢复码。每组仅限成功登录一次。",
    },
  },
  "en-US": {
    admin: { title: "Admin sign-in", description: "Use an account with access to the admin workspace." },
    warehouse: { title: "Warehouse sign-in", description: "Use an account with access to the warehouse workspace." },
    general: { title: "Staff sign-in", description: "Your account permissions determine which staff workspace opens after sign-in." },
    form: {
      email: "Work email", password: "Password", otp: "Authenticator code", recovery: "One-time recovery code",
      withOtp: "Sign in with authenticator", withRecovery: "Sign in with recovery code",
      switchToRecovery: "Use a recovery code instead", switchToOtp: "Use an authenticator code instead",
      recoveryHelp: "Enter or paste a 12-character code you saved during setup. Each code works only once.",
    },
  },
};

export function staffLoginCopy(next: string | null | undefined, locale: EnabledLocale = "zh-CN") {
  const selected = copy[locale];
  return { ...selected[staffDestinationArea(next) ?? "general"], ...selected.form };
}
