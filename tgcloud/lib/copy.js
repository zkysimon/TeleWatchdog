export function detectLocale(code) {
  return code?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function copy(locale) {
  if (locale === "zh") {
    return {
      open: "打开验证",
      prompt: (title) => `你申请加入《${title}》需要完成验证。\n请在 10 分钟内点击下方按钮打开小程序，完成 Turnstile 或系统生物识别。\n\n验证通过后会自动批准你这次入群申请，无需再次申请。`,
      test: "这是独立的验证演示，不会批准或拒绝任何真实入群申请。请在 10 分钟内打开下方小程序测试。",
      welcome: "TeleWatchdog · Telegram Serverless\n\n我会审核入群申请并拒绝明显的广告账号。启用严格 AI 自动批准时，资料满足全部保守条件才直接批准；其余申请人需要完成验证。AI 资料判断不是真人身份证明。\n\n/test — 测试验证小程序\n/status — 查看服务状态\n/help — 查看群组配置方法",
      help: "使用步骤：\n1. 将我加入目标群并设为管理员。\n2. 授予邀请用户（审批入群）权限；需要重复拒绝封禁时，再授予封禁用户权限。\n3. 开启“需要管理员批准”。\n4. 用另一个账号申请加入。\n\n我会私聊发送验证入口。验证通过后直接批准这一次申请，无需重新申请。验证有效期 10 分钟。",
      added: "入群审核已就绪。请申请加入以进行测试。",
      noRights: "请为我开启邀请用户（审批入群申请）管理员权限。",
      status: (ai, turnstile, pending, autoApprove = false) => `运行平台：Telegram Serverless\nAI 审核：${ai ? "已配置" : "未配置，明显广告和机器人仍拒绝，其他申请走验证"}\nAI 自动批准：${autoApprove ? "已启用严格模式（资料风险判断，不是真人证明）" : "已关闭"}\nTurnstile：${turnstile ? "已配置" : "未配置，真实入群使用生物识别"}\n生物识别：已启用\n你的待验证申请：${pending}\n入群流程：${autoApprove ? "申请 → 严格 AI 批准，或私聊验证后批准同一次申请" : "申请 → 私聊验证 → 自动批准同一次申请"}\n超时申请：群消息、频道动态、私聊或小程序操作时补清理，失败保留重试；完全无活动时无法准时关闭\n\n发送 /test 可独立测试验证页面。`,
    };
  }
  return {
    open: "Open verification",
    prompt: (title) => `Your request to join "${title}" requires verification.\nOpen the Mini App below within 10 minutes and complete Turnstile or biometric verification.\n\nOnce verified, this same join request is approved automatically — no need to request again.`,
    test: "This is a standalone verification demo. It never approves or declines a real join request. Open the Mini App below within 10 minutes to try it.",
    welcome: "TeleWatchdog · Telegram Serverless\n\nI review join requests and reject obvious advertising accounts. When strict AI auto-admission is enabled, profiles must pass every conservative check; all other applicants verify. AI profile assessment is not proof of personhood.\n\n/test — Try the verification Mini App\n/status — Service status\n/help — Group setup instructions",
    help: "Setup:\n1. Add me to your group as an administrator.\n2. Grant Invite Users (approve join requests), plus Ban Users for repeated-rejection bans.\n3. Turn on Approve new members.\n4. Apply to join from another account.\n\nI send a private verification link. Once verified, that same request is approved automatically — no second request needed. Verification expires in 10 minutes.",
    added: "Join guard is ready. Send a join request to test.",
    noRights: "Please grant me the Invite Users / approve join requests administrator permission.",
    status: (ai, turnstile, pending, autoApprove = false) => `Platform: Telegram Serverless\nAI review: ${ai ? "configured" : "not configured; obvious ads and bots are still declined, other requests verify"}\nAI auto-admission: ${autoApprove ? "strict mode enabled (profile risk assessment, not proof of personhood)" : "disabled"}\nTurnstile: ${turnstile ? "configured" : "not configured; use biometrics for real requests"}\nBiometrics: enabled\nYour pending verifications: ${pending}\nFlow: ${autoApprove ? "request → strict AI admission or private verification → same request approved" : "request → private verification → same request approved"}\nExpired requests: cleanup on messages, channel posts or Mini App activity; failures remain queued. No activity means no scheduled closure.\n\nSend /test for a standalone verification demo.`,
  };
}
