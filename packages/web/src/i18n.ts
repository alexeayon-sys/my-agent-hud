import { useEffect, useState } from "react";
import i18next from "i18next";

export type AppLanguage = "zh-CN" | "en";

const LANG_STORAGE_KEY = "my_agent_hud_lang";

function detectInitialLanguage(): AppLanguage {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === "zh-CN" || saved === "en") return saved;
  } catch {
    // ignore storage errors
  }
  return "zh-CN";
}

const resources = {
  "zh-CN": {
    translation: {
      app: {
        title: "My Agent HUD",
        live: "实时已连接",
        reconnecting: "重连中…",
        approvalsBadge: "待审批 {{count}}",
        settings: "设置",
        hud: "HUD",
        pairPhone: "配对设备",
        new: "新建",
        emptyDesktopHint: "选择一个会话以查看对话并远程续聊",
        emptyDesktopSub: "桌面浮窗与手机端共享同一套实时状态。",
        pairTitle: "My Agent HUD · 设备配对",
        pairDesc: "远程访问需要宿主桌面端提供的配对令牌（或扫描配对二维码）。",
        pairPlaceholder: "粘贴配对令牌…",
        pairSubmit: "配对并连接",
        pairInvalid: "配对令牌无效。",
        relayTokenPlaceholder: "输入中继访问令牌（mobileSessionToken）…",
      },
      device: {
        currentDevice: "当前设备",
        noDevices: "暂无已配对设备",
        lanDirect: "内网直连",
        cloudRelay: "云端中继",
        offline: "离线",
        online: "在线",
        sheetTitle: "切换桌面设备",
        sheetSub: "优先使用 内网直连，不可达时自动切换云端中继",
        pendingCount: "{{count}} 项待审批",
        modeAuto: "自动（内网优先）",
        modeRelay: "仅云端中继",
        modeLan: "仅内网直连",
        connectionMode: "连接模式",
        relayUrlLabel: "云中继地址（可选）",
        relayUrlPlaceholder: "https://relay.example.com",
        lanUrlLabel: "内网直连地址（可选）",
        lanUrlPlaceholder: "http://192.0.2.12:47890",
        saveConnection: "应用连接配置",
        switchedTo: "已切换至 {{name}}",
        localHost: "本机服务",
      },
      filter: {
        all: "全部",
        running: "运行中",
        antigravity: "AGY",
        codex: "Codex",
        searchPlaceholder: "搜索会话或工作目录…",
      },
      quota: {
        h5: "5小时额度",
        weekly: "周额度",
        resetIn: "重置于 {{time}}",
        soon: "即将重置",
        tok5h: "5h 用量",
        h5d7: "5h / 7d",
        filterTip: "点击筛选 {{agent}} 会话",
      },
      sparkline: {
        title: "24小时用量",
        tok: "tok",
        perHour: "/时",
        hint: "按住或滑动柱状图查看各时段 Token 明细",
        agy: "AGY",
        codex: "Codex",
      },
      approval: {
        waiting: "等待决策",
        allow: "允许",
        deny: "拒绝",
        swipeHint: "右滑允许 · 左滑拒绝 · 点击查看详情",
        releaseToAllow: "松手立即允许",
        releaseToDeny: "松手立即拒绝",
        allowedToast: "已允许工具执行",
        deniedToast: "已拒绝工具执行",
        failedToast: "审批提交失败",
        detailTitle: "工具审批详情",
        toolLabel: "工具名称",
        agentLabel: "所属 Agent",
        summaryLabel: "操作摘要",
        payloadLabel: "请求参数（Payload）",
        remainingTime: "剩余响应时间 {{sec}}s",
        expired: "已超时",
      },
      session: {
        noMatching: "暂无匹配的会话",
        newReply: "有新回复",
        loading: "正在加载对话记录…",
        emptyMessages: "暂无对话记录。",
        loadFailed: "加载对话记录失败",
        thinking: "思考过程",
        liveStream: "实时输出流",
        replyPlaceholder: "向 {{agent}} 发送指令（Enter 发送，Shift+Enter 换行）…",
        modelPlaceholder: "模型",
        send: "发送",
        sending: "发送中…",
        promptDispatched: "指令已下发",
        sendFailed: "发送失败",
        back: "返回",
        jumpDesktop: "在桌面打开",
        openedFolder: "已打开工作区目录",
        focusedApp: "已在桌面聚焦窗口",
        focusUnavailable: "当前平台不支持窗口聚焦",
        jumpDesktopOnly: "桌面端当前离线，无法回跳",
        toggleThinking: "显示/隐藏思考过程",
      },
      settings: {
        title: "通知与远程设置",
        qrPair: "扫码配对",
        language: "界面语言",
        langZh: "简体中文",
        langEn: "English",
        enablePush: "开启远程推送通知",
        notifyStop: "回合结束时通知",
        notifyApproval: "需要工具审批时通知",
        barkLabel: "Bark 推送地址（iOS）",
        ntfyLabel: "ntfy 推送地址",
        webhookLabel: "Webhook 地址",
        externalQuotaLabel: "外部 AGY 配额 JSON 路径（可选）",
        save: "保存设置",
        saving: "保存中…",
        saved: "已保存。",
        savedToast: "设置已保存",
        saveFailed: "保存失败",
        testPush: "发送测试推送",
        sendingTest: "正在发送…",
        addChannelFirst: "请先填写 Bark / ntfy / Webhook 地址。",
        testFailed: "测试推送失败",
        loading: "正在加载设置…",
      },
      newSession: {
        title: "发起新远程会话",
        cancel: "取消",
        agent: "选择 Agent",
        titleLabel: "会话标题（可选）",
        titlePlaceholder: "例如：修复单元测试失败",
        cwdLabel: "工作目录（可选）",
        modelLabel: "模型（可选）",
        modelPlaceholderAgy: "flash / pro / …",
        modelPlaceholderCodex: "默认读取 config.toml",
        promptLabel: "任务指令（Prompt）",
        promptPlaceholder: "描述需要执行的任务…",
        launch: "发起会话",
        dispatching: "正在下发…",
        failed: "发起会话失败",
      },
      pairing: {
        title: "配对手机 / 远程浏览器",
        close: "关闭",
        selectUrl: "选择网络地址",
        desc: "使用手机相机扫码（需处于同一 Wi-Fi 或 Tailscale/WireGuard 内网）。配对链接会自动写入会话 Cookie 并保存访问令牌。",
        copyUrl: "复制配对链接",
        copied: "已复制配对链接！",
        loadFailed: "获取配对信息失败（仅宿主机 localhost 可读取配对二维码）",
      },
    },
  },
  en: {
    translation: {
      app: {
        title: "My Agent HUD",
        live: "LIVE",
        reconnecting: "RECONNECTING",
        approvalsBadge: "Approvals: {{count}}",
        settings: "Settings",
        hud: "HUD",
        pairPhone: "Pair Phone",
        new: "New",
        emptyDesktopHint: "Select a session to inspect transcript & reply remotely",
        emptyDesktopSub: "Your floating desktop HUD and mobile PWA share the exact same live state.",
        pairTitle: "My Agent HUD · Pair Device",
        pairDesc: "Remote access requires your pairing token from the host desktop HUD (or scan the Pairing QR).",
        pairPlaceholder: "Paste pairing token...",
        pairSubmit: "Pair & Connect",
        pairInvalid: "Invalid pairing token.",
        relayTokenPlaceholder: "Enter relay mobileSessionToken...",
      },
      device: {
        currentDevice: "Current Device",
        noDevices: "No paired devices",
        lanDirect: "LAN Direct",
        cloudRelay: "Cloud Relay",
        offline: "Offline",
        online: "Online",
        sheetTitle: "Switch Desktop Device",
        sheetSub: "Prefers LAN direct connection, falls back to Cloud Relay",
        pendingCount: "{{count}} pending",
        modeAuto: "Auto (LAN First)",
        modeRelay: "Cloud Relay Only",
        modeLan: "LAN Direct Only",
        connectionMode: "Connection Mode",
        relayUrlLabel: "Cloud Relay URL (optional)",
        relayUrlPlaceholder: "https://relay.example.com",
        lanUrlLabel: "LAN Direct URL (optional)",
        lanUrlPlaceholder: "http://192.0.2.12:47890",
        saveConnection: "Apply Connection",
        switchedTo: "Switched to {{name}}",
        localHost: "Local Host",
      },
      filter: {
        all: "All",
        running: "Active",
        antigravity: "AGY",
        codex: "Codex",
        searchPlaceholder: "Search sessions ( / )...",
      },
      quota: {
        h5: "5h",
        weekly: "Weekly",
        resetIn: "rst {{time}}",
        soon: "soon",
        tok5h: "5h tok",
        h5d7: "5h / 7d",
        filterTip: "Click to filter {{agent}} sessions",
      },
      sparkline: {
        title: "24h Activity",
        tok: "tok",
        perHour: "/h",
        hint: "Drag or hover bars for 30-minute token breakdown",
        agy: "AGY",
        codex: "Codex",
      },
      approval: {
        waiting: "WAITING",
        allow: "Allow",
        deny: "Deny",
        swipeHint: "Swipe right to allow · Swipe left to deny · Tap for details",
        releaseToAllow: "Release to Allow",
        releaseToDeny: "Release to Deny",
        allowedToast: "Tool allowed",
        deniedToast: "Tool denied",
        failedToast: "Approval failed",
        detailTitle: "Approval Details",
        toolLabel: "Tool Name",
        agentLabel: "Agent",
        summaryLabel: "Summary",
        payloadLabel: "Payload",
        remainingTime: "Remaining {{sec}}s",
        expired: "Expired",
      },
      session: {
        noMatching: "No matching sessions.",
        newReply: "New reply",
        loading: "Loading messages...",
        emptyMessages: "No messages recorded yet.",
        loadFailed: "Failed to load transcript",
        thinking: "Thinking",
        liveStream: "Live Stream",
        replyPlaceholder: "Reply to {{agent}} (Enter to send, Shift+Enter newline)...",
        modelPlaceholder: "model",
        send: "Send",
        sending: "...",
        promptDispatched: "Prompt dispatched",
        sendFailed: "Send failed",
        back: "Back",
        jumpDesktop: "Focus on Desktop",
        openedFolder: "Opened workspace folder",
        focusedApp: "Focused app",
        focusUnavailable: "Focus unavailable on this platform",
        jumpDesktopOnly: "Desktop is offline or unreachable",
        toggleThinking: "Toggle thinking blocks",
      },
      settings: {
        title: "Notifications & Remote",
        qrPair: "QR Pair",
        language: "Language",
        langZh: "简体中文",
        langEn: "English",
        enablePush: "Enable Push Notifications",
        notifyStop: "Notify on Turn Stop",
        notifyApproval: "Notify on Tool Approval",
        barkLabel: "Bark URL (iOS)",
        ntfyLabel: "ntfy URL",
        webhookLabel: "Webhook URL",
        externalQuotaLabel: "External AGY Quota JSON Path (optional)",
        save: "Save",
        saving: "Saving...",
        saved: "Saved.",
        savedToast: "Settings saved",
        saveFailed: "Save failed",
        testPush: "Test Push",
        sendingTest: "Sending...",
        addChannelFirst: "Add a Bark / ntfy / Webhook URL first.",
        testFailed: "Test failed",
        loading: "Loading settings...",
      },
      newSession: {
        title: "Start New Remote Session",
        cancel: "Cancel",
        agent: "Agent",
        titleLabel: "Title (optional)",
        titlePlaceholder: "e.g. Fix failing unit test",
        cwdLabel: "Working Directory (optional)",
        modelLabel: "Model (optional)",
        modelPlaceholderAgy: "flash / pro / ...",
        modelPlaceholderCodex: "default from config.toml",
        promptLabel: "Prompt",
        promptPlaceholder: "Describe the task...",
        launch: "Launch Session",
        dispatching: "Dispatching...",
        failed: "Failed to start session",
      },
      pairing: {
        title: "Pair Phone / Remote Browser",
        close: "Close",
        selectUrl: "Select Network URL",
        desc: "Scan with your phone camera (on the same Wi-Fi or Tailscale network). The pairing URL sets an HttpOnly session cookie and saves your token automatically.",
        copyUrl: "Copy Pairing URL",
        copied: "Copied Pairing Link!",
        loadFailed: "Failed to load pairing info (only readable from localhost on the host machine)",
      },
    },
  },
};

void i18next.init({
  lng: detectInitialLanguage(),
  fallbackLng: "zh-CN",
  resources,
  interpolation: { escapeValue: false },
});

export function setAppLanguage(lang: AppLanguage): void {
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // ignore
  }
  void i18next.changeLanguage(lang);
}

export function getAppLanguage(): AppLanguage {
  return i18next.language === "en" ? "en" : "zh-CN";
}

export function useT() {
  const [lang, setLang] = useState<AppLanguage>(getAppLanguage);

  useEffect(() => {
    const handler = (lng: string) => {
      setLang(lng === "en" ? "en" : "zh-CN");
    };
    i18next.on("languageChanged", handler);
    return () => {
      i18next.off("languageChanged", handler);
    };
  }, []);

  const t = (key: string, opts?: Record<string, string | number>) =>
    i18next.t(key, opts);

  return { t, lang, setLanguage: setAppLanguage };
}
