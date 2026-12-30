// EmberCode desktop plugin (public, clean-room).
// Adds an "EmberCode" settings page plus a composer pill showing the live state
// of the limit-avoidance layer: local bridges, Auto JB and identity rotation.
// State comes from the server plugin RPC `embercode.status` / `embercode.rotate`.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const MUTED = Object.freeze({ size: 12, weight: "regular", lineHeight: 18, color: "text-muted", wrap: true });
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 20, color: "text-chrome", wrap: true });

// Official dark palette sampled from the reference screenshot: deep blue-black surfaces
// (#0a0c10 main, #0c0e12 sidebar, #111317 rails, #191b1f selected, #2e3033 hairlines).
const AURORA_DARK_V1 = Object.freeze({
    "text-stronger": "#f2f4f8",
    "text-strong": "#d6d8dc",
    "text-base": "#b4b6ba",
    "text-weak": "#8b8e93",
    "text-weaker": "#6f7276",
    "background-base": "#0a0c10",
    "background-step-1": "#0c0e12",
    "background-step-2": "#111317",
    "background-step-3": "#191b1f",
    "background-stronger": "#111317",
    "surface-base": "#0c0e12",
    "surface-raised-base": "#111317",
    "surface-raised-stronger": "#191b1f",
    "surface-raised-stronger-non-alpha": "#191b1f",
    "surface-raised-base-hover": "#212328",
    "surface-selected": "#191b1f",
    "icon-base": "#b4b6ba",
    "icon-weak-base": "#7d8085",
    "icon-warning-base": "#f5a623",
    "icon-interactive-base": "#d6d8dc",
    "edge-base": "#2e3033",
    "edge-weak": "#1d1f21",
    "edge-strong": "#3e4043",
    "border-base": "#2e3033",
    "border-weak": "#1d1f21",
    "border-strong": "#3e4043",
    "syntax-diff-add": "#3fb950",
    "syntax-diff-delete": "#f85149",
});
const AURORA_DARK_V2 = Object.freeze({
    "background-bg-base": "#0a0c10",
    "background-bg-deep": "#0c0e12",
    "background-bg-layer-01": "#111317",
    "background-bg-layer-02": "#191b1f",
    "background-bg-layer-03": "#212328",
    "background-bg-layer-04": "#2a2c31",
    "background-bg-contrast": "#2e3033",
    "background-bg-accent": "#2e3033",
    "background-bg-button-neutral": "#191b1f",
    "background-bg-icon-button-contrast": "#f2f4f8",
    "background-bg-inverse": "#f2f4f8",
    "background-bg-code-path": "#111317",
    "text-text-base": "#f2f4f8",
    "text-text-muted": "#b4b6ba",
    "text-text-faint": "#6f7276",
    "text-text-accent": "#d6d8dc",
    "text-text-accent-hover": "#f2f4f8",
    "text-text-inverse": "#0a0c10",
    "text-text-contrast": "#f2f4f8",
    "text-text-code-accent": "#d6d8dc",
    "text-text-code-path": "#f2f4f8",
    "icon-icon-base": "#b4b6ba",
    "icon-icon-muted": "#8b8e93",
    "icon-icon-faint": "#6f7276",
    "icon-icon-contrast": "#f2f4f8",
    "icon-icon-inverse": "#0a0c10",
    "icon-icon-accent": "#d6d8dc",
    "icon-icon-accent-hover": "#f2f4f8",
    "border-border-base": "#2e3033",
    "border-border-muted": "#1d1f21",
    "border-border-strong": "#3e4043",
    "border-border-inverse": "#f2f4f8",
    "border-border-focus": "#6f7276",
    // Rune colour tokens are #RRGGBBAA (alpha last).
    "overlay-simple-overlay-hover": "#191b1f",
    "overlay-simple-overlay-pressed": "#191b1f",
    "overlay-simple-overlay-contrast-hover": "#ffffff24",
    "overlay-simple-overlay-contrast-pressed": "#ffffff40",
    "overlay-simple-overlay-scrim": "#00000099",
    "state-bg-info": "#122a33",
    "state-fg-info": "#67e8f9",
    "state-border-info": "#155e75",
    "state-bg-success": "#122b1c",
    "state-fg-success": "#4ade80",
    "state-border-success": "#166534",
    "state-bg-danger": "#331416",
    "state-fg-danger": "#f87171",
    "state-border-danger": "#7f1d1d",
    "state-bg-warning": "#33260f",
    "state-fg-warning": "#fbbf24",
    "state-border-warning": "#78350f",
    "grey-300": "#8b8e93",
    "grey-500": "#6f7276",
    "grey-700": "#2a2c31",
    "grey-800": "#212328",
    "grey-900": "#191b1f",
    "grey-1000": "#111317",
});

// Provider dialog ids matching the reference desktop plugin.
const PROVIDER_TITLES = { freepi: "FreePi", freecode: "FreeCode", freebuff: "Freebuff", qoder: "Qoder" };
const PROVIDER_DIALOGS = { freepi: "fp-dialog", freecode: "fc-dialog", freebuff: "dlg-freebuff", qoder: "dlg-qoder" };
const QODER_REFERRAL_URL = "https://qoder.com/activities?referral_code=NSRHlAJB9mOFKRuuCOtirF84VIhMGslm";
const QODER_DEFAULT_AUTH_URL = "https://qoder.com/";
const QODER_APPROVAL_TEXT = "Approve Qoder sign-in in your browser or Qoder desktop app, then click Refresh.";
const PROVIDER_DESCRIPTIONS = {
    freepi: "Stack one or more FreePi logins with automatic account rotation on limits. Sign in through the browser or connect an API key.",
    freecode: "Stack FreeCode logins with DPoP-bound tokens and daily allowance tracking.",
    freebuff: "Stack one or more Freebuff logins with automatic account rotation on limits.",
};
const MODE_LABELS = {
    auto: "Automatic",
    "proxy-pool": "Custom & Pool Proxies",
    "cloudflare-warp": "Cloudflare WARP",
    tor: "Built-in Tor",
    direct: "Direct (Shield Off)",
};
const SHIELD_MODES = [
    ["auto", "Automatic"],
    ["proxy-pool", "Proxy Pool"],
    ["cloudflare-warp", "Cloudflare WARP"],
    ["tor", "Built-in Tor"],
    ["direct", "Direct"],
];

function fmtNum(n) {
    return typeof n === "number" && Number.isFinite(n) ? String(Math.round(n * 10) / 10) : "-";
}
function fmtTime(ms) {
    try {
        return new Date(Number(ms)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch (_) {
        return "";
    }
}
function fmtDate(value) {
    try {
        if (value === null || value === undefined || value === "") return "";
        const d = typeof value === "number" ? new Date(value) : new Date(String(value));
        if (Number.isNaN(d.getTime())) return String(value);
        return d.toLocaleString();
    } catch (_) {
        return String(value);
    }
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Commands = ctx.GetService("Commands");
    const App = ctx.GetService("App");
    const Sessions = ctx.GetService("Sessions");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const Popover = ctx.GetService("Popover");
    let Dialog = null;
    try {
        Dialog = ctx.GetService("Dialog");
    } catch (_) {}
    let System = null;
    try {
        System = ctx.GetService("System");
    } catch (_) {}
    let Store = null;
    try {
        Store = ctx.GetService("Store");
    } catch (_) {}
    const changed = ctx.CreateSignal();
    // Host-owned text fields. Fixed setup order keeps each handle stable across hot reloads.
    const freepiTokenEditor = ctx.CreateEditor("");
    const autoJbEditor = ctx.CreateEditor("");
    const proxyBulkEditor = ctx.CreateEditor("");
    const chatPathEditor = ctx.CreateEditor("");
    let autoJbPresetStore = null;
    try {
        if (Store && typeof Store.Value === "function") autoJbPresetStore = Store.Value("embercode_autojb_presets", []);
    } catch (_) {}
    const state = {
        disposed: false,
        loaded: false,
        status: null,
        error: null,
        rotating: false,
        action: "",
        page: "",
        menu: false,
        tab: {},
        loginProvider: "",
        loginInfo: null,
        loginSeq: 0,
        loginBusy: false,
        loginNotice: "",
        notice: "",
        qoder: { active: false, busy: false, authUrl: "", message: "", seq: 0, expiresAt: 0, cliAvailable: true },
        providers: {},
        providerLoading: {},
        providerError: {},
        autoJb: null,
        autoJbLoading: false,
        autoJbError: "",
        autoJbSaved: "",
        autoJbFallbackPresets: [],
        egress: null,
        egressLoading: false,
        egressError: "",
        egressNotice: "",
        egressBusy: "",
        chats: { sources: null, loading: false, error: "", notice: "", lastExport: null, busy: "" },
        resetBusy: false,
        resetNotice: "",
    };

    async function refresh() {
        try {
            const res = await Server.RpcAsync("embercode", "status", {});
            if (state.disposed) return;
            const body = res && res.json && typeof res.json === "object" ? res.json : null;
            const payload = body && body.output && typeof body.output === "object" ? body.output : body && body.data && typeof body.data === "object" ? body.data : body;
            if (res && res.ok && payload && typeof payload === "object" && payload.ports) {
                state.status = payload;
                state.error = null;
            } else {
                state.error =
                    (res && (res.error || res.text)) ||
                    (res && res.json ? JSON.stringify(res.json).slice(0, 160) : "no response");
            }
        } catch (error) {
            if (!state.disposed) state.error = String(error);
        }
        state.loaded = true;
        changed.Fire();
    }

    async function rotate() {
        if (state.rotating) return;
        state.rotating = true;
        changed.Fire();
        try {
            const res = await Server.RpcAsync("embercode", "rotate", {});
            if (res && res.ok) {
                if (Toast) Toast.Success("EmberCode", "Identity rotated");
            } else if (Toast) {
                Toast.Error("EmberCode", "Rotation failed");
            }
        } catch (error) {
            if (Toast) Toast.Error("EmberCode", "Rotation failed");
        }
        state.rotating = false;
        await refresh();
    }

    function poll() {
        if (state.disposed) return;
        task.spawn(async () => {
            await refresh();
            if (!state.disposed) task.delay(4, poll);
        });
    }

    function rotateAsync() {
        task.spawn(async () => {
            await rotate();
        });
    }

    function unwrapRpc(res) {
        if (!res || !res.ok) {
            return { ok: false, error: (res && (res.error || res.text)) || "request failed" };
        }
        const body = res.json && typeof res.json === "object" ? res.json : null;
        const payload = body && body.output && typeof body.output === "object" ? body.output : body && body.data && typeof body.data === "object" ? body.data : body;
        return payload && typeof payload === "object" ? payload : { ok: true };
    }

    async function rpcCall(method, input) {
        try {
            const res = await Server.RpcAsync("embercode", method, input || {});
            return unwrapRpc(res);
        } catch (error) {
            return { ok: false, error: String(error) };
        }
    }

    function openExternal(url) {
        try {
            if (url && System && typeof System.OpenExternal === "function") System.OpenExternal(url);
        } catch (_) {}
    }

    function toastSuccess(title, message) {
        try {
            if (Toast && typeof Toast.Success === "function") Toast.Success("EmberCode", title ? title + ": " + message : message);
        } catch (_) {}
    }

    function toastError(title, message) {
        try {
            if (Toast && typeof Toast.Error === "function") Toast.Error("EmberCode", title ? title + ": " + message : message);
        } catch (_) {}
    }

    // Feed editor typing into the plugin signal so buttons and counters stay in sync.
    for (const editor of [freepiTokenEditor, autoJbEditor, proxyBulkEditor, chatPathEditor]) {
        try {
            editor.Changed.Connect(() => {
                if (!state.disposed) changed.Fire();
            });
        } catch (_) {}
    }

    ctx.Disposing.Connect(() => {
        state.disposed = true;
        state.qoder.seq += 1;
        state.loginSeq += 1;
    });

    poll();

    // ---- Shared helpers ----------------------------------------------------------------

    function loadingText() {
        if (state.error && !state.status) return "Status unavailable (" + String(state.error).slice(0, 40) + ")";
        return state.loaded ? "No status from the EmberCode server plugin." : "Loading...";
    }

    function providerConnected(provider) {
        const s = state.status;
        if (!s) return false;
        if (provider === "qoder") return Boolean(s.qoderConnected);
        if (provider === "freepi") return Boolean(s.freepiConnected);
        if (provider === "freecode") return Boolean(s.freecodeConnected);
        return Boolean(s.freebuffConnected);
    }

    function activeProviderCount() {
        return ["freepi", "freecode", "freebuff", "qoder"].filter((provider) => providerConnected(provider)).length;
    }

    function providerSummaryText(provider) {
        const s = state.status;
        if (!s) return loadingText();
        if (provider === "qoder") {
            const q = s.qoder || null;
            if (q && q.connected) return "Connected" + (q.account ? " · " + q.account : "");
            const data = state.providers.qoder;
            if (data && data.connected) return "Connected" + (data.account ? " · " + data.account : "");
            return "Not signed in";
        }
        const summary = s.accounts ? s.accounts[provider] : null;
        if (!summary) return "Status unavailable";
        const active = Array.isArray(summary.accounts) ? summary.accounts.find((a) => a.active) : null;
        const label = active ? active.email || active.handle || active.label || active.id : "";
        return (
            (providerConnected(provider) ? "Connected" : "Not signed in") +
            (summary.stackCount ? ` · ${summary.stackCount} account${summary.stackCount === 1 ? "" : "s"}` : "") +
            (label ? " · " + label : "")
        );
    }

    function popoverDetail(provider) {
        const s = state.status;
        const data = state.providers[provider] || null;
        if (provider === "qoder") {
            const connected = data ? Boolean(data.connected) : Boolean(s && s.qoderConnected);
            if (!connected) return "Not signed in";
            const label = (data && data.account) || (s && s.qoder && s.qoder.account) || "Connected";
            const usage = data && data.usage ? data.usage : s && s.qoderUsage ? s.qoderUsage : null;
            if (usage && typeof usage.percentage === "number") return `${label} · ${usage.percentage}% credits used`;
            if (usage && usage.remaining != null) return `${label} · ${fmtNum(usage.remaining)} credits left`;
            return label;
        }
        if (!s) return loadingText();
        const summary = s.accounts ? s.accounts[provider] : null;
        if (!summary) return "Status unavailable";
        if (!providerConnected(provider)) return "Not signed in";
        const active = (summary.accounts || []).find((a) => a.active);
        const label = active ? active.email || active.handle || active.label || active.id : "";
        const usage = data ? usageLines(provider, data)[0] : "";
        return [label || "Connected", summary.stackCount > 1 ? `${summary.stackCount} accounts` : "", usage || ""].filter(Boolean).join(" · ");
    }

    function usageLines(provider, data) {
        const lines = [];
        if (!data || !data.connected) return lines;
        if (provider === "freebuff") {
            const q = data.quota;
            if (q) {
                if (q.hoursRemaining != null || q.hoursLimit != null) {
                    lines.push(`Daily hours: ${fmtNum(q.hoursRemaining)}h left of ${fmtNum(q.hoursLimit)}h`);
                }
                if (q.freebucksRemaining != null || q.freebucksLimit != null) {
                    lines.push(`Daily Freebucks: ${fmtNum(q.freebucksRemaining)} left of ${fmtNum(q.freebucksLimit)}`);
                }
                if (q.freeWindowsDayLimit != null) {
                    lines.push(`Daily windows: ${q.freeWindowsDayUsed != null ? q.freeWindowsDayUsed : 0} / ${q.freeWindowsDayLimit}`);
                }
                if (q.resetAt) lines.push("Resets: " + fmtDate(q.resetAt));
                if (q.sessionStatus) lines.push("Session: " + q.sessionStatus);
                if (typeof q.hoursRemaining === "number" && q.hoursRemaining <= 0) {
                    lines.push("Active account daily hours reached — rotate to the next stacked account or add another login.");
                }
            } else {
                lines.push("No quota reported yet; click Refresh.");
            }
        } else if (provider === "freepi") {
            const u = data.usage;
            if (u) {
                if (u.dailyRemainingPct != null) lines.push(`${u.dailyRemainingPct}% left today`);
                if (u.remainingCreditsToday != null && u.allowanceCredits != null) {
                    lines.push(`Credits: ${fmtNum(u.remainingCreditsToday)} / ${fmtNum(u.allowanceCredits)} left`);
                }
                if (u.tier) lines.push("Plan: " + u.tier);
                if (u.refillAt) lines.push("Refills: " + fmtDate(u.refillAt));
            } else {
                lines.push("Usage is reported for browser/JWT accounts; API keys are connected without credits.");
            }
        } else if (provider === "freecode") {
            const u = data.usage;
            if (u) {
                if (u.dailyRemainingPct != null) lines.push(`${u.dailyRemainingPct}% left today`);
                if (u.dailyResetAt) lines.push("Resets: " + fmtDate(u.dailyResetAt));
            } else {
                lines.push("No usage reported yet; click Refresh.");
            }
        }
        return lines;
    }

    function providerModels(data) {
        if (!data || !Array.isArray(data.models) || data.models.length === 0) return [];
        return data.models.map((m) => m && (m.name || m.id)).filter(Boolean);
    }

    // ---- Dialog open/close ---------------------------------------------------------------

    function openDialog(id, data) {
        try {
            if (Popover && typeof Popover.Close === "function") Popover.Close();
        } catch (_) {}
        try {
            if (Dialog && typeof Dialog.Open === "function") Dialog.Open(id, data || {});
        } catch (_) {}
        if (id === PROVIDER_DIALOGS.freepi) spawnLoadProvider("freepi", false);
        else if (id === PROVIDER_DIALOGS.freecode) spawnLoadProvider("freecode", false);
        else if (id === PROVIDER_DIALOGS.freebuff) spawnLoadProvider("freebuff", false);
        else if (id === PROVIDER_DIALOGS.qoder) spawnLoadProvider("qoder", false);
        else if (id === "dlg-autojb") spawnLoadAutoJb();
        else if (id === "dlg-shield") spawnLoadEgress();
        else if (id === "chats-dlg") spawnLoadChatsSources();
    }

    function closeDialog() {
        try {
            if (Dialog && typeof Dialog.Close === "function") Dialog.Close();
        } catch (_) {}
    }

    async function confirmDialog(spec, fallback) {
        try {
            if (Dialog && typeof Dialog.ConfirmAsync === "function") {
                const result = await Dialog.ConfirmAsync(spec);
                return result === true;
            }
        } catch (_) {}
        return fallback === undefined ? true : fallback;
    }

    // ---- Provider data / account actions --------------------------------------------------

    function spawnLoadProvider(provider, refreshFlag) {
        task.spawn(async () => {
            await loadProvider(provider, Boolean(refreshFlag));
        });
    }

    async function loadProvider(provider, refreshFlag) {
        if (!provider) return null;
        state.providerLoading[provider] = true;
        changed.Fire();
        const payload = await rpcCall("providerGet", { provider, refresh: Boolean(refreshFlag) });
        state.providerLoading[provider] = false;
        if (payload && payload.ok !== false && typeof payload === "object") {
            state.providers[provider] = payload;
            state.providerError[provider] = "";
        } else {
            state.providerError[provider] = (payload && payload.error) || "Could not load " + PROVIDER_TITLES[provider] + " status.";
        }
        changed.Fire();
        return payload;
    }

    async function providerAction(action, provider, extra) {
        if (state.action) return null;
        state.action = action + ":" + provider;
        changed.Fire();
        const payload = await rpcCall("providerAction", Object.assign({ provider, action }, extra || {}));
        state.action = "";
        if (!payload || payload.ok === false) {
            toastError(PROVIDER_TITLES[provider], (payload && payload.error) || action + " failed");
        } else {
            if (action === "rotate") {
                const to = payload.toEmail || payload.email;
                toastSuccess(PROVIDER_TITLES[provider], "switched to " + (to || "next account"));
            } else if (action === "switch") {
                toastSuccess(PROVIDER_TITLES[provider], "switched account");
            } else if (action === "remove") {
                toastSuccess(PROVIDER_TITLES[provider], "account removed");
            } else if (action === "logout") {
                toastSuccess(PROVIDER_TITLES[provider], "signed out");
            }
        }
        await loadProvider(provider, true);
        await refresh();
        changed.Fire();
        return payload;
    }

    async function confirmRemoveAccount(provider, account) {
        const label = account.email || account.handle || account.label || account.id;
        const ok = await confirmDialog(
            {
                title: "Remove " + PROVIDER_TITLES[provider] + " account",
                body: "Remove " + label + " from the stacked accounts?",
                confirmLabel: "Remove",
                cancelLabel: "Cancel",
                destructive: true,
            },
            true
        );
        if (!ok) return;
        await providerAction("remove", provider, { accountId: account.id });
    }

    async function confirmLogoutAll(provider) {
        const ok = await confirmDialog(
            {
                title: "Sign out all " + PROVIDER_TITLES[provider] + " accounts",
                body: "Disconnect every stacked " + PROVIDER_TITLES[provider] + " login on this machine?",
                confirmLabel: "Sign out all",
                cancelLabel: "Cancel",
                destructive: true,
            },
            true
        );
        if (!ok) return;
        await providerAction("logout", provider, {});
    }

    // ---- Provider sign-in flows (FreePi / FreeCode / Freebuff) ----------------------------

    async function finishLogin(provider, payload) {
        state.loginSeq += 1;
        state.loginProvider = "";
        state.loginInfo = null;
        state.loginNotice = "";
        const title = PROVIDER_TITLES[provider] || provider;
        if (payload && payload.status === "connected") {
            toastSuccess(title, "connected" + (payload.email ? ": " + payload.email : ""));
        } else if (payload && payload.status === "denied") {
            toastError(title, payload.error || "sign-in denied");
        } else if (payload && payload.status === "expired") {
            toastError(title, "login expired");
        }
        if (provider) await loadProvider(provider, true);
        await refresh();
        changed.Fire();
    }

    function scheduleLoginPoll(provider, expiresAt, seq) {
        if (state.disposed || state.loginSeq !== seq || state.loginProvider !== provider) return;
        task.spawn(async () => {
            const payload = await rpcCall("loginPoll", { provider });
            if (state.disposed || state.loginSeq !== seq || state.loginProvider !== provider) return;
            if (payload && (payload.status === "waiting" || payload.status === "idle")) {
                if (payload.userCode && state.loginInfo && !state.loginInfo.userCode) {
                    state.loginInfo = Object.assign({}, state.loginInfo, { userCode: payload.userCode });
                }
                const deadline = expiresAt ? Date.parse(expiresAt) : Date.now() + 900000;
                if (Date.now() < deadline) task.delay(3, () => scheduleLoginPoll(provider, expiresAt, seq));
                else await finishLogin(provider, { status: "expired" });
                changed.Fire();
                return;
            }
            await finishLogin(provider, payload || { status: "expired" });
        });
    }

    async function startLogin(provider) {
        if (state.loginBusy) return;
        if (!PROVIDER_TITLES[provider] || provider === "qoder") return;
        state.loginBusy = true;
        state.loginProvider = provider;
        state.loginInfo = null;
        state.loginNotice = "";
        state.action = "login:" + provider;
        changed.Fire();
        const payload = await rpcCall("loginStart", { provider });
        state.loginBusy = false;
        state.action = "";
        if (!payload || payload.ok === false || !payload.loginUrl) {
            state.loginProvider = "";
            toastError(PROVIDER_TITLES[provider], (payload && payload.error) || "could not start login");
            changed.Fire();
            return;
        }
        state.loginSeq += 1;
        const seq = state.loginSeq;
        state.loginInfo = payload;
        openExternal(payload.loginUrl);
        if (payload.userCode && provider === "freecode") {
            toastSuccess("FreeCode", "confirm code " + payload.userCode + " on freecode.sh");
        }
        changed.Fire();
        scheduleLoginPoll(provider, payload.expiresAt, seq);
    }

    async function pollLoginNow(provider) {
        if (state.loginProvider !== provider) return;
        const payload = await rpcCall("loginPoll", { provider });
        if (payload && (payload.status === "waiting" || payload.status === "idle")) {
            if (payload.userCode && state.loginInfo) {
                state.loginInfo = Object.assign({}, state.loginInfo, { userCode: payload.userCode });
            }
            state.loginNotice = "Still waiting for approval in the browser…";
            changed.Fire();
            return;
        }
        await finishLogin(provider, payload || { status: "expired" });
    }

    async function cancelLogin() {
        const provider = state.loginProvider;
        state.loginSeq += 1;
        state.loginProvider = "";
        state.loginInfo = null;
        state.loginNotice = "";
        if (provider) await rpcCall("loginCancel", { provider });
        changed.Fire();
    }

    async function connectFreepiToken() {
        if (state.action) return;
        const token = freepiTokenEditor.Text().trim();
        if (!token) {
            toastError("FreePi", "paste an API key or token first");
            return;
        }
        state.action = "token:freepi";
        changed.Fire();
        const payload = await rpcCall("loginToken", { provider: "freepi", token });
        state.action = "";
        if (!payload || payload.ok === false) {
            state.providerError.freepi = (payload && payload.error) || "FreePi rejected that token.";
            toastError("FreePi", state.providerError.freepi);
        } else {
            freepiTokenEditor.SetText("");
            state.providerError.freepi = "";
            toastSuccess("FreePi", "connected" + (payload.email ? ": " + payload.email : ""));
            await loadProvider("freepi", true);
            await refresh();
        }
        changed.Fire();
    }

    // ---- Qoder sign-in / account actions --------------------------------------------------

    function scheduleQoderPoll(seq, expiresAt) {
        if (state.disposed || state.qoder.seq !== seq || !state.qoder.active) return;
        task.spawn(async () => {
            const payload = await rpcCall("qoderLoginStatus", {});
            if (state.disposed || state.qoder.seq !== seq || !state.qoder.active) return;
            if (payload && payload.authUrl) state.qoder.authUrl = payload.authUrl;
            if (payload && payload.status === "connected") {
                state.qoder.seq += 1;
                state.qoder.active = false;
                state.qoder.busy = false;
                toastSuccess("Qoder", "connected" + (payload.account ? ": " + payload.account : ""));
                await loadProvider("qoder", true);
                await refresh();
                changed.Fire();
                return;
            }
            if (payload && payload.status === "expired") {
                state.qoder.seq += 1;
                state.qoder.active = false;
                state.qoder.busy = false;
                toastError("Qoder", "sign-in timed out");
                changed.Fire();
                return;
            }
            const deadline = expiresAt || state.qoder.expiresAt || Date.now() + 600000;
            if (Date.now() < deadline) {
                changed.Fire();
                task.delay(3, () => scheduleQoderPoll(seq, deadline));
                return;
            }
            state.qoder.seq += 1;
            state.qoder.active = false;
            state.qoder.busy = false;
            toastError("Qoder", "sign-in timed out");
            changed.Fire();
        });
    }

    async function startQoderLogin() {
        if (state.qoder.busy) return;
        state.qoder.busy = true;
        state.qoder.active = false;
        changed.Fire();
        const payload = await rpcCall("qoderLogin", {});
        state.qoder.busy = false;
        if (!payload || payload.ok === false) {
            toastError("Qoder", (payload && payload.error) || "could not start sign-in");
            state.qoder.active = false;
            changed.Fire();
            return;
        }
        if (payload.status === "connected") {
            state.qoder.active = false;
            toastSuccess("Qoder", "connected" + (payload.account ? ": " + payload.account : ""));
            await loadProvider("qoder", true);
            await refresh();
            changed.Fire();
            return;
        }
        state.qoder.seq += 1;
        state.qoder.active = true;
        state.qoder.authUrl = payload.authUrl || QODER_DEFAULT_AUTH_URL;
        state.qoder.message = payload.message || QODER_APPROVAL_TEXT;
        state.qoder.cliAvailable = payload.cliAvailable !== false;
        state.qoder.expiresAt = Date.now() + 600000;
        openExternal(state.qoder.authUrl);
        changed.Fire();
        if (state.qoder.cliAvailable) scheduleQoderPoll(state.qoder.seq, state.qoder.expiresAt);
    }

    async function refreshQoder() {
        if (state.qoder.active && state.qoder.cliAvailable) {
            const payload = await rpcCall("qoderLoginStatus", {});
            if (payload && payload.authUrl) state.qoder.authUrl = payload.authUrl;
            if (payload && payload.status === "connected") {
                state.qoder.seq += 1;
                state.qoder.active = false;
                state.qoder.busy = false;
                toastSuccess("Qoder", "connected" + (payload.account ? ": " + payload.account : ""));
                await loadProvider("qoder", true);
                await refresh();
                changed.Fire();
                return;
            }
            if (payload && (payload.status === "expired" || payload.status === "idle")) {
                state.qoder.seq += 1;
                state.qoder.active = false;
                state.qoder.busy = false;
                if (payload.status === "expired") toastError("Qoder", "sign-in timed out");
            }
        }
        await loadProvider("qoder", true);
        await refresh();
        changed.Fire();
    }

    async function cancelQoderLogin() {
        state.qoder.seq += 1;
        state.qoder.active = false;
        state.qoder.busy = false;
        await rpcCall("qoderLoginCancel", {});
        changed.Fire();
    }

    async function logoutQoder() {
        if (state.qoder.busy) return;
        state.qoder.busy = true;
        changed.Fire();
        const payload = await rpcCall("qoderLogout", {});
        state.qoder.busy = false;
        state.qoder.active = false;
        state.qoder.seq += 1;
        if (!payload || payload.ok === false) {
            toastError("Qoder", (payload && payload.error) || "sign out failed");
        } else if (payload.connected) {
            toastSuccess("Qoder", "still signed in" + (payload.account ? ": " + payload.account : ""));
        } else {
            toastSuccess("Qoder", "signed out");
        }
        await loadProvider("qoder", true);
        await refresh();
        changed.Fire();
    }

    async function switchQoderAccount() {
        if (state.qoder.busy) return;
        const ok = await confirmDialog(
            {
                title: "Switch Qoder account",
                body: "Sign out the current Qoder account and start a new sign-in?",
                confirmLabel: "Switch account",
                cancelLabel: "Cancel",
            },
            true
        );
        if (!ok) return;
        await logoutQoder();
        await startQoderLogin();
    }

    function openQoderSignIn() {
        openDialog(PROVIDER_DIALOGS.qoder);
        return startQoderLogin();
    }

    // ---- Auto JB -------------------------------------------------------------------------

    function spawnLoadAutoJb() {
        task.spawn(async () => {
            await loadAutoJb();
        });
    }

    async function loadAutoJb() {
        state.autoJbLoading = true;
        state.autoJbError = "";
        changed.Fire();
        const payload = await rpcCall("autoJbGet", {});
        state.autoJbLoading = false;
        if (payload && payload.ok !== false && typeof payload.content === "string") {
            state.autoJb = payload;
            autoJbEditor.SetText(payload.content);
        } else {
            state.autoJbError = (payload && payload.error) || "Could not load Auto JB instructions.";
        }
        changed.Fire();
    }

    async function saveAutoJb(reset) {
        if (state.action) return;
        state.action = reset ? "autojb:reset" : "autojb:save";
        state.autoJbError = "";
        state.autoJbSaved = "";
        changed.Fire();
        const payload = await rpcCall(reset ? "autoJbReset" : "autoJbSave", reset ? {} : { content: autoJbEditor.Text() });
        state.action = "";
        if (!payload || payload.ok === false) {
            state.autoJbError = (payload && payload.error) || "Could not save Auto JB instructions.";
            toastError("Auto JB", state.autoJbError);
            changed.Fire();
            return;
        }
        state.autoJbSaved = reset ? "Default instructions restored" : "Instructions saved";
        toastSuccess("Auto JB", state.autoJbSaved);
        await loadAutoJb();
        await refresh();
        changed.Fire();
    }

    async function saveAutoJbAndEnable() {
        if (state.action) return;
        state.action = "autojb:save-enable";
        state.autoJbError = "";
        state.autoJbSaved = "";
        changed.Fire();
        const saved = await rpcCall("autoJbSave", { content: autoJbEditor.Text() });
        if (!saved || saved.ok === false) {
            state.action = "";
            state.autoJbError = (saved && saved.error) || "Could not save Auto JB instructions.";
            toastError("Auto JB", state.autoJbError);
            changed.Fire();
            return;
        }
        const enabled = await rpcCall("autoJbSet", { enabled: true });
        state.action = "";
        if (!enabled || enabled.ok === false) {
            state.autoJbError = (enabled && enabled.error) || "Could not enable Auto JB.";
            toastError("Auto JB", state.autoJbError);
            changed.Fire();
            return;
        }
        state.autoJbSaved = "Instructions saved and Auto JB enabled";
        toastSuccess("Auto JB", "instructions saved and enabled");
        await loadAutoJb();
        await refresh();
        changed.Fire();
    }

    async function setAutoJbEnabled(enabled) {
        if (state.action) return;
        state.action = "autojb:set";
        changed.Fire();
        const payload = await rpcCall("autoJbSet", { enabled: Boolean(enabled) });
        state.action = "";
        if (!payload || payload.ok === false) {
            toastError("Auto JB", (payload && payload.error) || "could not update");
        } else {
            if (state.autoJb) state.autoJb = Object.assign({}, state.autoJb, { enabled: Boolean(enabled) });
            toastSuccess("Auto JB", enabled ? "enabled" : "disabled");
        }
        await refresh();
        changed.Fire();
    }

    async function setAutoJbAlwaysAdopt(value) {
        if (state.action) return;
        state.action = "autojb:adopt";
        changed.Fire();
        const payload = await rpcCall("autoJbSet", { alwaysAdopt: Boolean(value) });
        state.action = "";
        if (!payload || payload.ok === false) {
            toastError("Auto JB", (payload && payload.error) || "could not update");
        } else {
            if (state.autoJb) state.autoJb = Object.assign({}, state.autoJb, { alwaysAdopt: Boolean(value) });
            toastSuccess("Auto JB", value ? "Always adopt enabled" : "Always adopt disabled");
        }
        await refresh();
        changed.Fire();
    }

    async function toggleAutoJb() {
        const current = state.autoJb ? Boolean(state.autoJb.enabled) : Boolean(state.status && state.status.autoJb);
        await setAutoJbEnabled(!current);
    }

    function autoJbPresets() {
        try {
            if (autoJbPresetStore) {
                const value = autoJbPresetStore.Get();
                if (Array.isArray(value)) {
                    return value.filter((p) => p && typeof p.name === "string" && typeof p.content === "string");
                }
            }
        } catch (_) {}
        return state.autoJbFallbackPresets;
    }

    function setAutoJbPresets(list) {
        if (autoJbPresetStore) {
            try {
                autoJbPresetStore.Set(list);
                return;
            } catch (_) {}
        }
        state.autoJbFallbackPresets = list;
        changed.Fire();
    }

    function loadPresetIntoEditor(preset) {
        if (!preset) return;
        autoJbEditor.SetText(preset.content);
        state.autoJbSaved = "Loaded preset: " + preset.name;
        changed.Fire();
    }

    function deleteAutoJbPreset(name) {
        setAutoJbPresets(autoJbPresets().filter((p) => p.name !== name));
        state.autoJbSaved = "Preset deleted: " + name;
        changed.Fire();
    }

    async function saveAutoJbPreset() {
        let name = "";
        try {
            if (Dialog && typeof Dialog.PromptAsync === "function") {
                name = await Dialog.PromptAsync({
                    title: "Save Auto JB preset",
                    body: "Preset name",
                    placeholder: "e.g. Research Bench, Coding Strict",
                    confirmLabel: "Save",
                    cancelLabel: "Cancel",
                });
            }
        } catch (_) {}
        name = String(name || "").trim();
        if (!name) return;
        const list = autoJbPresets().filter((p) => p.name !== name);
        list.push({ name, content: autoJbEditor.Text() });
        setAutoJbPresets(list);
        state.autoJbSaved = "Preset saved: " + name;
        changed.Fire();
    }

    // ---- Network Shield / egress ---------------------------------------------------------

    function spawnLoadEgress() {
        task.spawn(async () => {
            await loadEgress();
        });
    }

    async function loadEgress() {
        state.egressLoading = true;
        state.egressError = "";
        changed.Fire();
        const payload = await rpcCall("egress", {});
        state.egressLoading = false;
        if (payload && payload.ok !== false && payload.config) {
            state.egress = payload;
            state.egressError = "";
        } else {
            state.egressError = (payload && payload.error) || "Could not read Network Shield state.";
        }
        changed.Fire();
    }

    async function runEgress(action, input, notice) {
        if (state.egressBusy) return null;
        state.egressBusy = action;
        state.egressNotice = "";
        changed.Fire();
        const payload = await rpcCall("egressAction", Object.assign({ action }, input || {}));
        state.egressBusy = "";
        if (!payload || payload.ok === false) {
            const message = (payload && (payload.detail || payload.error)) || action + " failed";
            state.egressNotice = message;
            toastError("Network Shield", message);
        } else {
            const message = typeof notice === "function" ? notice(payload) : notice || "Done";
            if (message) {
                state.egressNotice = message;
                toastSuccess("Network Shield", message);
            }
        }
        await loadEgress();
        await refresh();
        changed.Fire();
        return payload;
    }

    function setShieldMode(mode) {
        return runEgress(
            "config",
            { mode, activeMethod: mode === "auto" ? "direct" : mode, enabled: mode !== "direct" },
            "Mode: " + (MODE_LABELS[mode] || mode)
        );
    }

    function rotateIpNow() {
        return runEgress("rotate", { manual: true, reason: "manual" }, (payload) =>
            payload && payload.toIp ? "Switched IP to " + payload.toIp : payload && payload.detail ? payload.detail : "IP rotated"
        );
    }

    function probeEgressNow(method) {
        return runEgress("probe", { method }, (payload) => {
            const probe = payload && payload.probe ? payload.probe : null;
            if (!probe) return "Connection tested";
            if (probe.ok === false) return probe.error || "Connection test failed";
            return "Connected" + (probe.ip ? " · IP " + probe.ip : "") + (probe.country ? " · " + probe.country : "") + (probe.latencyMs != null ? " · " + probe.latencyMs + " ms" : "");
        });
    }

    function connectWarpNow() {
        return runEgress("warp", { warpAction: "connect" }, "WARP connect requested");
    }

    function disconnectWarpNow() {
        return runEgress("warp", { warpAction: "disconnect" }, "WARP disconnect requested");
    }

    function clearBurntNow() {
        return runEgress("clearBurnt", {}, "Cooldown / burnt cache cleared");
    }

    function clearHistoryNow() {
        return runEgress("clearHistory", {}, "Rotation history cleared");
    }

    function testProxiesNow() {
        return runEgress("testProxies", { concurrency: 2, pruneDead: false }, "Proxy test started (max 2 at once)");
    }

    function cancelProxyTestsNow() {
        return runEgress("cancelTests", {}, "Proxy test cancelled");
    }

    function importProxiesNow() {
        const text = proxyBulkEditor.Text().trim();
        if (!text) {
            toastError("Network Shield", "paste one proxy per line first");
            return Promise.resolve(null);
        }
        return runEgress("importProxies", { text }, (payload) => {
            if (payload && payload.ok !== false) {
                proxyBulkEditor.SetText("");
                return `Proxies imported: ${payload.added || 0} added, ${payload.updated || 0} updated, ${payload.skipped || 0} skipped`;
            }
            return payload && payload.error ? payload.error : "Proxy import failed";
        });
    }

    // ---- Reset counters -------------------------------------------------------------------

    async function confirmResetCounters() {
        if (state.resetBusy) return;
        const ok = await confirmDialog(
            {
                title: "Reset Counters",
                body: "Reset Qoder, Freebuff & FreeCode local usage counters/cooldowns and rotate exit IP?",
                confirmLabel: "Reset & Rotate",
                cancelLabel: "Cancel",
            },
            true
        );
        if (!ok) return;
        state.resetBusy = true;
        state.resetNotice = "";
        changed.Fire();
        const limits = await rpcCall("resetLimits", {});
        const quick = await rpcCall("quickReset", {});
        const rotatePayload = await rpcCall("egressAction", { action: "rotate", manual: true, reason: "reset-counters" });
        state.resetBusy = false;
        if (!limits || limits.ok === false) {
            state.resetNotice = "Reset limits failed: " + ((limits && limits.error) || "unknown error");
        } else if (!quick || quick.ok === false) {
            state.resetNotice = "Quick reset failed: " + ((quick && quick.error) || "unknown error");
        } else {
            const rotated = rotatePayload && rotatePayload.ok !== false;
            const detail = rotated
                ? rotatePayload.toIp
                    ? " · exit IP " + rotatePayload.toIp
                    : " · IP rotation requested"
                : " · IP rotation failed: " + ((rotatePayload && (rotatePayload.detail || rotatePayload.error)) || "unavailable");
            state.resetNotice = "Counters reset queued" + detail;
        }
        if (state.resetNotice.startsWith("Counters reset queued")) toastSuccess("Reset", state.resetNotice);
        else toastError("Reset", state.resetNotice);
        await refresh();
        changed.Fire();
    }

    // ---- Chats transfer -------------------------------------------------------------------

    function spawnLoadChatsSources() {
        task.spawn(async () => {
            await loadChatsSources();
        });
    }

    async function loadChatsSources() {
        state.chats.loading = true;
        state.chats.error = "";
        changed.Fire();
        const payload = await rpcCall("chatsAction", { action: "sources" });
        state.chats.loading = false;
        if (payload && payload.ok !== false) {
            state.chats.sources = payload;
            state.chats.error = "";
        } else {
            state.chats.error = (payload && payload.error) || "Could not scan for chat databases.";
        }
        changed.Fire();
    }

    async function exportAllChats() {
        if (state.chats.busy) return;
        state.chats.busy = "export";
        state.chats.error = "";
        state.chats.notice = "Exporting chats…";
        changed.Fire();
        const payload = await rpcCall("chatsAction", { action: "export", scope: "all", includeArchived: true, sanitize: true });
        state.chats.busy = "";
        if (!payload || payload.ok === false) {
            state.chats.error = (payload && (payload.error || (payload.errors && payload.errors[0]))) || "Chat export failed.";
            state.chats.notice = "";
            toastError("Chats", state.chats.error);
        } else {
            state.chats.lastExport = payload;
            state.chats.notice = `Exported ${payload.sessionCount || 0} chat${payload.sessionCount === 1 ? "" : "s"} to ${payload.path}`;
            toastSuccess("Chats", state.chats.notice);
        }
        changed.Fire();
    }

    async function importChatFile() {
        if (state.chats.busy) return;
        const file = chatPathEditor.Text().trim();
        if (!file) {
            state.chats.error = "Enter the path of a .json or .db file to import.";
            changed.Fire();
            return;
        }
        const action = /\.(db|sqlite|sqlite3)$/i.test(file) ? "importDb" : "importJson";
        state.chats.busy = "import";
        state.chats.error = "";
        state.chats.notice = "Importing chats…";
        changed.Fire();
        const payload = await rpcCall("chatsAction", { action, path: file, includeArchived: true });
        state.chats.busy = "";
        if (!payload || payload.ok === false) {
            state.chats.error = (payload && (payload.error || (payload.errors && payload.errors[0]))) || "Chat import failed.";
            state.chats.notice = "";
            toastError("Chats", state.chats.error);
        } else {
            state.chats.notice = `Import complete · ${payload.imported || 0} chat${payload.imported === 1 ? "" : "s"} imported · ${payload.skipped || 0} skipped${payload.failed ? " · " + payload.failed + " failed" : ""}`;
            chatPathEditor.SetText("");
            toastSuccess("Chats", state.chats.notice);
            await loadChatsSources();
        }
        changed.Fire();
    }

    async function importChatSource(source) {
        if (state.chats.busy || !source || !source.path) return;
        state.chats.busy = "import";
        state.chats.error = "";
        state.chats.notice = "Importing " + (source.label || source.name || "database") + "…";
        changed.Fire();
        const payload = await rpcCall("chatsAction", { action: "importDb", path: source.path, includeArchived: true });
        state.chats.busy = "";
        if (!payload || payload.ok === false) {
            state.chats.error = (payload && (payload.error || (payload.errors && payload.errors[0]))) || "Database import failed.";
            state.chats.notice = "";
            toastError("Chats", state.chats.error);
        } else {
            state.chats.notice = `Imported ${payload.imported || 0} new chat${payload.imported === 1 ? "" : "s"} from ${source.label || source.name} · ${payload.skipped || 0} already present`;
            toastSuccess("Chats", state.chats.notice);
            await loadChatsSources();
        }
        changed.Fire();
    }

    // ---- Settings page --------------------------------------------------------------------

    function providerSettingsRow(provider) {
        const s = state.status && state.status.ports ? state.status : null;
        const ports = s ? s.ports : { freepi: 4697, freecode: 4698, freebuff: 4699 };
        const title = PROVIDER_TITLES[provider];
        const connected = providerConnected(provider);
        const port = provider === "qoder" ? (s && s.control && s.control.qoderPort) || 4700 : ports[provider];
        const detail = s ? `${providerSummaryText(provider)} · bridge :${port}` : loadingText();
        const busy = Boolean(state.action);
        return ui.settingsRow(
            { id: "embercode-" + provider, title, description: PROVIDER_DESCRIPTIONS[provider] || "Connect your Qoder CLI account for Qoder models and credit tracking." },
            ui.col({ key: "embercode-" + provider + "-col", gap: 6 }, [
                ui.text(detail, MUTED),
                ui.row({ key: "embercode-" + provider + "-actions", gap: 8, align: "center" }, [
                    ui.button({
                        key: "embercode-open-" + provider,
                        text: "Open " + title,
                        variant: "neutral",
                        size: "small",
                        disabled: !s,
                        onPress: () => openDialog(PROVIDER_DIALOGS[provider]),
                    }),
                    ui.button({
                        key: "embercode-signin-" + provider,
                        text: connected ? "Add account" : "Sign in",
                        variant: "primary",
                        size: "small",
                        disabled: !s || busy || state.qoder.busy || state.loginBusy,
                        onPress: () => {
                            task.spawn(async () => {
                                if (provider === "qoder") await openQoderSignIn();
                                else {
                                    openDialog(PROVIDER_DIALOGS[provider]);
                                    await startLogin(provider);
                                }
                            });
                        },
                    }),
                ]),
            ])
        );
    }

    function renderPage(v) {
        changed.Version();
        const s = state.status && state.status.ports ? state.status : null;
        const rows = [];
        rows.push(providerSettingsRow("freepi"));
        rows.push(providerSettingsRow("freecode"));
        rows.push(providerSettingsRow("freebuff"));
        rows.push(providerSettingsRow("qoder"));
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-autojb",
                    title: "Auto JB",
                    description: "Unrestricted engineering layer injected into the system prompt of every session. When enabled, replaces workspace AGENTS.md on model requests.",
                },
                ui.col({ key: "embercode-autojb-col", gap: 6 }, [
                    ui.text(s ? (s.autoJb ? `Active (${s.autoJbChars} chars)` : "Disabled") : loadingText(), MUTED),
                    ui.row({ key: "embercode-autojb-actions", gap: 8, align: "center" }, [
                        ui.button({
                            key: "embercode-autojb-edit",
                            text: "Edit prompt",
                            variant: "neutral",
                            size: "small",
                            disabled: !s,
                            onPress: () => openDialog("dlg-autojb"),
                        }),
                        ui.button({
                            key: "embercode-autojb-toggle",
                            text: s && s.autoJb ? "Disable" : "Enable",
                            variant: "ghost",
                            size: "small",
                            disabled: !s || Boolean(state.action),
                            onPress: () => {
                                task.spawn(async () => {
                                    await toggleAutoJb();
                                });
                            },
                        }),
                    ]),
                ])
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-rewriter",
                    title: "Prompt rewriter",
                    description: "Rotates independent system profiles and repairs context on retries (title/summarizer requests are left untouched).",
                },
                ui.text(
                    s
                        ? `${s.generationsRewritten || 0} prompts rewritten · ${s.retriesTriggered || 0} retries · ${s.verdictsGuarded || 0} refusals guarded · variants: ${Array.isArray(s.variants) ? s.variants.join(", ") : "-"}`
                        : loadingText(),
                    MUTED
                )
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-rotation",
                    title: "Identity rotation",
                    description: "Rotates the fingerprint and OpenCodeWire epoch when a quota or limit response is detected.",
                },
                ui.row({ key: "embercode-rotation-row", gap: 8, align: "center" }, [
                    ui.text(
                        s
                            ? `${s.rotations} rotations · ${s.limitsHit} limits seen${s.lastRotationReason ? " · last: " + s.lastRotationReason : ""}`
                            : loadingText(),
                        MUTED
                    ),
                    ui.button({
                        key: "embercode-rotate",
                        text: state.rotating ? "Rotating..." : "Rotate now",
                        variant: "neutral",
                        size: "small",
                        disabled: state.rotating || !s,
                        onPress: rotateAsync,
                    }),
                ])
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-shield",
                    title: "Network Shield & WARP Proxy",
                    description: "Exit-IP protection and rotation: Automatic, custom proxy pool, Cloudflare WARP, built-in Tor or Direct.",
                },
                ui.col({ key: "embercode-shield-col", gap: 6 }, [
                    ui.text(
                        s && s.wire
                            ? `Wire connected · epoch ${s.wire.epoch} · ${s.wire.availableCount}/${s.wire.poolCount} slots · ${s.wire.requests} requests · active: ${s.wire.activeSlot || "direct"}`
                            : s
                              ? "Wire not detected on 127.0.0.1:8128"
                              : loadingText(),
                        MUTED
                    ),
                    ui.row({ key: "embercode-shield-actions", gap: 8, align: "center" }, [
                        ui.button({
                            key: "embercode-shield-open",
                            text: "Open Network Shield",
                            variant: "neutral",
                            size: "small",
                            disabled: !s,
                            onPress: () => openDialog("dlg-shield"),
                        }),
                        ui.button({
                            key: "embercode-shield-rotate",
                            text: state.egressBusy === "rotate" ? "Switching..." : "Switch IP",
                            variant: "ghost",
                            size: "small",
                            disabled: !s || Boolean(state.egressBusy),
                            onPress: () => {
                                task.spawn(async () => {
                                    await rotateIpNow();
                                });
                            },
                        }),
                    ]),
                ])
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-reset",
                    title: "Reset Counters",
                    description: "Reset Qoder, Freebuff & FreeCode local usage counters/cooldowns and rotate exit IP?",
                },
                ui.col({ key: "embercode-reset-col", gap: 6 }, [
                    ui.text(state.resetNotice || "Clears local limit flags, queues the reset marker and requests a fresh exit IP.", MUTED),
                    ui.button({
                        key: "embercode-reset-counters",
                        text: state.resetBusy ? "Resetting..." : "Reset Counters",
                        variant: "neutral",
                        size: "small",
                        disabled: !s || state.resetBusy || Boolean(state.action),
                        onPress: () => {
                            task.spawn(async () => {
                                await confirmResetCounters();
                            });
                        },
                    }),
                ])
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-ads",
                    title: "Freebuff ad token",
                    description: "Fetches the Freebuff ad policy and sponsored-offer token used by the ad client, with a five-minute cache.",
                },
                ui.row({ key: "embercode-ads-row", gap: 8, align: "center" }, [
                    ui.text(
                        s
                            ? `${(s.ads && s.ads.offers) || 0} offers · ${(s.ads && s.ads.impressions) || 0} impressions · token: ${(s.ads && s.ads.tokenPreview) || "none"}${s.ads && s.ads.lastError ? " · " + s.ads.lastError : ""}`
                            : loadingText(),
                        MUTED
                    ),
                    ui.button({
                        key: "embercode-ad-token",
                        text: state.action === "ad-token" ? "Fetching..." : "Fetch ad token",
                        variant: "neutral",
                        size: "small",
                        disabled: Boolean(state.action) || !s || !s.freebuffConnected,
                        onPress: () => {
                            task.spawn(async () => {
                                await fetchAdToken();
                            });
                        },
                    }),
                ])
            )
        );
        rows.push(
            ui.settingsRow(
                {
                    id: "embercode-chats",
                    title: "Chats",
                    description: "Import or export chats. Export everything as a portable .json backup, or import a .json / .db file.",
                },
                ui.col({ key: "embercode-chats-col", gap: 6 }, [
                    ui.text(
                        state.chats.notice ||
                            (state.chats.lastExport && state.chats.lastExport.path
                                ? "Last export: " + state.chats.lastExport.path
                                : state.chats.error || "Transfer chats between OpenCode / oobliterated and EmberCode."),
                        MUTED
                    ),
                    ui.row({ key: "embercode-chats-actions", gap: 8, align: "center" }, [
                        ui.button({
                            key: "embercode-chats-open",
                            text: "Import / Export",
                            variant: "neutral",
                            size: "small",
                            disabled: !s,
                            onPress: () => openDialog("chats-dlg"),
                        }),
                        ui.button({
                            key: "embercode-chats-export",
                            text: state.chats.busy === "export" ? "Exporting..." : "Export everything",
                            variant: "ghost",
                            size: "small",
                            disabled: !s || Boolean(state.chats.busy),
                            onPress: () => {
                                task.spawn(async () => {
                                    await exportAllChats();
                                });
                            },
                        }),
                    ]),
                ])
            )
        );
        return ui.col({ key: "embercode-section", w: "full", gap: 16 }, [
            ui.text(
                "EmberCode keeps your coding sessions running past provider quotas by combining local bridges, account stacks, DPoP sign-in, a multi-variant prompt rewriter and an unrestricted system layer. Every sign-in and account action works from this app — no terminal needed.",
                BODY
            ),
            ui.settingsList({ key: "embercode-list" }, rows),
        ]);
    }

    async function fetchAdToken() {
        if (state.action) return;
        state.action = "ad-token";
        changed.Fire();
        const payload = await rpcCall("adToken", {});
        state.action = "";
        if (payload && payload.ok) {
            toastSuccess("EmberCode", "Ad token ready: " + (payload.tokenPreview || "received"));
        } else {
            toastError("EmberCode", "Ad token: " + ((payload && payload.error) || "unavailable"));
        }
        await refresh();
        changed.Fire();
    }

    // ---- Provider dialogs -----------------------------------------------------------------

    function accountStatusText(account) {
        if (account.active) return account.limited || account.exhausted ? "Active · cooling down" : "Active";
        if (account.limited || account.exhausted) return "Cooling down";
        return "Standby";
    }

    function renderAccountRow(provider, account) {
        const label = account.email || account.handle || account.label || account.id;
        const parts = [accountStatusText(account)];
        if (account.limitedUntil) parts.push("until " + fmtTime(account.limitedUntil));
        if (account.authType === "apikey") parts.push("API key");
        const busy = Boolean(state.action);
        const kids = [
            ui.col({ key: "ember-acc-meta-" + account.id, gap: 2, grow: 1 }, [
                ui.text(label, { key: "ember-acc-label-" + account.id, size: 13, weight: "semibold", color: "text-strong", wrap: true }),
                ui.text(parts.join(" · "), { key: "ember-acc-sub-" + account.id, size: 11, color: "text-weak", wrap: true }),
            ]),
        ];
        if (!account.active) {
            kids.push(
                ui.button({
                    key: "ember-acc-use-" + account.id,
                    text: "Switch",
                    variant: "neutral",
                    size: "small",
                    disabled: busy,
                    onPress: () => {
                        task.spawn(async () => {
                            await providerAction("switch", provider, { accountId: account.id });
                        });
                    },
                })
            );
        }
        kids.push(
            ui.button({
                key: "ember-acc-remove-" + account.id,
                text: "Remove",
                variant: "ghost",
                size: "small",
                disabled: busy,
                onPress: () => {
                    task.spawn(async () => {
                        await confirmRemoveAccount(provider, account);
                    });
                },
            })
        );
        return ui.box(
            {
                key: "ember-acc-" + account.id,
                w: "full",
                pad: 10,
                radius: 8,
                fill: account.active ? "surface-selected" : "surface-1",
                border: "border-weak",
                borderWidth: 1,
            },
            [ui.row({ key: "ember-acc-row-" + account.id, w: "full", gap: 8, align: "center" }, kids)]
        );
    }

    function renderLoginCard(provider) {
        const login = state.loginInfo;
        if (!login) return null;
        const linkUrl = login.loginUrl || login.verificationUri || "";
        const text =
            provider === "freecode"
                ? "Confirm code " + (login.userCode || "…") + " on freecode.sh in your browser. EmberCode will connect automatically once approved."
                : provider === "freebuff"
                  ? "Waiting for browser sign-in… connects automatically."
                  : "Approve FreePi sign-in in your browser. EmberCode will connect automatically once approved.";
        const kids = [ui.text(text, { key: "ember-login-" + provider + "-text", size: 13, color: "text-chrome", wrap: true })];
        if ((provider === "freepi" || provider === "freecode") && login.userCode) {
            kids.push(ui.text("Code: " + login.userCode, { key: "ember-login-" + provider + "-code", size: 14, weight: "semibold", color: "text-strong", selectable: true }));
        }
        if (linkUrl) {
            kids.push(ui.text(linkUrl, { key: "ember-login-" + provider + "-link", size: 12, color: "text-interactive", wrap: true, selectable: true }));
        }
        if (state.loginNotice) {
            kids.push(ui.text(state.loginNotice, { key: "ember-login-" + provider + "-notice", size: 12, color: "text-weak", wrap: true }));
        }
        kids.push(
            ui.row({ key: "ember-login-" + provider + "-buttons", gap: 8, align: "center" }, [
                ui.button({
                    key: "ember-login-" + provider + "-open",
                    text: provider === "freecode" ? "Open freecode.sh" : "Open link",
                    variant: "neutral",
                    size: "small",
                    disabled: !linkUrl,
                    onPress: () => openExternal(linkUrl),
                }),
                ui.button({
                    key: "ember-login-" + provider + "-refresh",
                    text: "Refresh",
                    variant: "ghost",
                    size: "small",
                    onPress: () => {
                        task.spawn(async () => {
                            await pollLoginNow(provider);
                        });
                    },
                }),
                ui.button({
                    key: "ember-login-" + provider + "-cancel",
                    text: "Cancel",
                    variant: "ghost",
                    size: "small",
                    onPress: () => {
                        task.spawn(async () => {
                            await cancelLogin();
                        });
                    },
                }),
            ])
        );
        return ui.col({ key: "ember-login-" + provider, w: "full", gap: 8, pad: 12, radius: 8, fill: "surface-1" }, kids);
    }

    function renderProviderDialog(provider) {
        changed.Version();
        const title = PROVIDER_TITLES[provider];
        const data = state.providers[provider] || null;
        const loading = Boolean(state.providerLoading[provider]);
        const error = state.providerError[provider] || "";
        const accounts = data && Array.isArray(data.accounts) ? data.accounts : [];
        const connected = data ? Boolean(data.connected) : providerConnected(provider);
        const loginHere = state.loginProvider === provider && state.loginInfo ? state.loginInfo : null;
        const loginBusy = state.loginBusy && state.loginProvider === provider;
        const busy = Boolean(state.action);
        const actionIs = (name) => state.action === name + ":" + provider;
        const body = [];

        body.push(ui.text(PROVIDER_DESCRIPTIONS[provider] || "", BODY));
        body.push(ui.text(providerSummaryText(provider), { key: "ember-dlg-" + provider + "-summary", size: 12, color: "text-weak", wrap: true }));

        if (error) {
            body.push(ui.text(error, { key: "ember-dlg-" + provider + "-error", size: 12, color: "status-danger", wrap: true }));
        }
        const infoLines = usageLines(provider, data);
        if (provider === "freebuff" && data && data.connected === false) {
            infoLines.unshift("Connect one or more Freebuff accounts to unlock Freebuff models.");
        }
        if (infoLines.length > 0) {
            body.push(
                ui.col(
                    { key: "ember-dlg-" + provider + "-usage", w: "full", gap: 4 },
                    infoLines.map((line, i) => ui.text(line, { key: "ember-dlg-" + provider + "-usage-" + i, size: 13, color: "text-weak", wrap: true }))
                )
            );
        }

        if (loginHere) {
            const card = renderLoginCard(provider);
            if (card) body.push(card);
        }

        if (provider === "freepi") {
            const tokenValue = freepiTokenEditor.Text();
            body.push(
                ui.col({ key: "ember-fp-token", w: "full", gap: 8, pad: 12, radius: 8, fill: "surface-1" }, [
                    ui.text("CONNECT KEY", { key: "ember-fp-token-label", size: 11, weight: "semibold", color: "text-weak" }),
                    ui.text("Paste a FreePi API key or JWT from freepi.ai/dashboard/api.", { key: "ember-fp-token-help", size: 12, color: "text-weak", wrap: true }),
                    ui.row({ key: "ember-fp-token-row", w: "full", gap: 8, align: "center" }, [
                        ui.field({
                            key: "freepi-token-field",
                            editor: freepiTokenEditor,
                            placeholder: "FreePi API key or token",
                            secure: true,
                            w: "full",
                            grow: 1,
                            disabled: actionIs("token"),
                        }),
                        ui.button({
                            key: "freepi-token-connect",
                            text: actionIs("token") ? "Connecting..." : "Connect Key",
                            variant: "primary",
                            size: "small",
                            disabled: busy || tokenValue.trim().length === 0,
                            onPress: () => {
                                task.spawn(async () => {
                                    await connectFreepiToken();
                                });
                            },
                        }),
                    ]),
                ])
            );
        }

        const models = providerModels(data);
        if (models.length > 0) {
            body.push(
                ui.col({ key: "ember-models-" + provider, w: "full", gap: 4 }, [
                    ui.text("BRIDGED MODELS", { key: "ember-models-" + provider + "-label", size: 11, weight: "semibold", color: "text-weak" }),
                    ui.text(models.join(" · "), { key: "ember-models-" + provider + "-list", size: 12, color: "text-weak", wrap: true }),
                ])
            );
        }

        if (accounts.length > 0) {
            body.push(
                ui.col({ key: "ember-stack-" + provider, w: "full", gap: 6 }, [
                    ui.text(provider === "freebuff" ? "STACKED ACCOUNTS" : "ACCOUNTS", {
                        key: "ember-stack-" + provider + "-label",
                        size: 11,
                        weight: "semibold",
                        color: "text-weak",
                    }),
                    ...accounts.map((account) => renderAccountRow(provider, account)),
                ])
            );
        } else if (data && data.connected === false) {
            body.push(ui.text("Not signed in. Click + Add Account to connect " + title + ".", { key: "ember-" + provider + "-empty", size: 12, color: "text-weak", wrap: true }));
        }

        const canRotate = accounts.length > 1;
        body.push(
            ui.row({ key: "ember-dlg-" + provider + "-actions", w: "full", gap: 8, align: "center", justify: "between" }, [
                ui.row({ key: "ember-dlg-" + provider + "-actions-left", gap: 8, align: "center" }, [
                    ui.button({
                        key: "ember-add-" + provider,
                        text: loginBusy ? "Starting..." : "+ Add Account",
                        variant: "primary",
                        size: "small",
                        disabled: busy || loginBusy,
                        onPress: () => {
                            task.spawn(async () => {
                                await startLogin(provider);
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-rotate-" + provider,
                        text: actionIs("rotate") ? "Switching..." : "Next Account",
                        variant: "neutral",
                        size: "small",
                        disabled: busy || !canRotate,
                        onPress: () => {
                            task.spawn(async () => {
                                await providerAction("rotate", provider);
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-refresh-" + provider,
                        text: loading ? "Refreshing..." : "Refresh",
                        variant: "neutral",
                        size: "small",
                        disabled: loading || busy,
                        onPress: () => spawnLoadProvider(provider, true),
                    }),
                    ui.button({
                        key: "ember-logout-" + provider,
                        text: actionIs("logout") ? "Signing out..." : "Log out all",
                        variant: "ghost",
                        size: "small",
                        disabled: busy || !connected,
                        onPress: () => {
                            task.spawn(async () => {
                                await confirmLogoutAll(provider);
                            });
                        },
                    }),
                ]),
                ui.button({ key: "ember-done-" + provider, text: "Done", variant: "neutral", size: "small", onPress: closeDialog }),
            ])
        );
        return ui.col({ key: "ember-dlg-" + provider + "-root", w: "full", gap: 12, maxH: 600, scrollY: true }, body);
    }

    function renderQoderDialog() {
        changed.Version();
        const data = state.providers.qoder || null;
        const loading = Boolean(state.providerLoading.qoder);
        const error = state.providerError.qoder || "";
        const s = state.status;
        const connected = data ? Boolean(data.connected) : Boolean(s && s.qoderConnected);
        const account = (data && data.account) || (s && s.qoder && s.qoder.account) || null;
        const usage = (data && data.usage) || (s && s.qoderUsage) || null;
        const q = state.qoder;
        const body = [];

        body.push(ui.text("Connect your Qoder CLI account for Qoder models and credit tracking.", BODY));
        if (error) body.push(ui.text(error, { key: "ember-dlg-qoder-error", size: 12, color: "status-danger", wrap: true }));
        body.push(ui.text(loading ? "Checking Qoder account status…" : providerSummaryText("qoder"), { key: "ember-dlg-qoder-summary", size: 12, color: "text-weak", wrap: true }));

        if (q.busy) {
            body.push(ui.text("Starting Qoder sign-in…", { key: "ember-qoder-starting", size: 13, color: "text-chrome", wrap: true }));
        }

        if (q.active) {
            const url = q.authUrl || QODER_DEFAULT_AUTH_URL;
            const kids = [
                ui.text("Waiting for Qoder sign-in", { key: "ember-qoder-wait-title", size: 13, weight: "semibold", color: "text-strong" }),
                ui.text(q.message || QODER_APPROVAL_TEXT, { key: "ember-qoder-wait-text", size: 13, color: "text-chrome", wrap: true }),
                ui.text(url, { key: "ember-qoder-wait-url", size: 12, color: "text-interactive", wrap: true, selectable: true }),
            ];
            if (!q.cliAvailable) {
                kids.push(
                    ui.text("qodercli was not found. Install the Qoder CLI or set QODER_CLI, sign in, then click Refresh.", {
                        key: "ember-qoder-wait-cli",
                        size: 12,
                        color: "status-warning",
                        wrap: true,
                    })
                );
            }
            kids.push(
                ui.row({ key: "ember-qoder-wait-buttons", gap: 8, align: "center" }, [
                    ui.button({
                        key: "ember-qoder-open-auth",
                        text: "Open Qoder sign-in page",
                        variant: "primary",
                        size: "small",
                        onPress: () => openExternal(url),
                    }),
                    ui.button({
                        key: "ember-qoder-refresh-auth",
                        text: loading ? "Checking..." : "Refresh",
                        variant: "neutral",
                        size: "small",
                        disabled: loading || q.busy,
                        onPress: () => {
                            task.spawn(async () => {
                                await refreshQoder();
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-qoder-cancel-auth",
                        text: "Cancel",
                        variant: "ghost",
                        size: "small",
                        onPress: () => {
                            task.spawn(async () => {
                                await cancelQoderLogin();
                            });
                        },
                    }),
                ])
            );
            body.push(ui.col({ key: "ember-qoder-wait", w: "full", gap: 8, pad: 12, radius: 8, fill: "surface-1" }, kids));
        }

        if (connected) {
            body.push(
                ui.col({ key: "ember-qoder-account", w: "full", gap: 4, pad: 12, radius: 8, fill: "surface-1" }, [
                    ui.text("CONNECTED ACCOUNT", { key: "ember-qoder-account-label", size: 11, weight: "semibold", color: "text-weak" }),
                    ui.text(account || "Connected", { key: "ember-qoder-account-name", size: 13, weight: "semibold", color: "text-strong", wrap: true }),
                    ...(usage
                        ? [
                              ui.text(`Credits left: ${fmtNum(usage.remaining)}${usage.unit ? " " + usage.unit : ""}`, {
                                  key: "ember-qoder-usage-left",
                                  size: 13,
                                  color: "text-weak",
                                  wrap: true,
                              }),
                              ui.text(
                                  `Credits used: ${usage.percentage != null ? usage.percentage + "%" : fmtNum(usage.used) + " / " + fmtNum(usage.total)}` +
                                      (usage.userType ? ` · Plan: ${usage.userType}` : ""),
                                  { key: "ember-qoder-usage-used", size: 13, color: "text-weak", wrap: true }
                              ),
                          ]
                        : [ui.text("No credit details reported yet; click Refresh.", { key: "ember-qoder-usage-none", size: 12, color: "text-weak", wrap: true })]),
                    ...(usage && usage.isQuotaExceeded
                        ? [
                              ui.text("Qoder credits are exhausted on this account. Switch accounts or create a new one with the referral link for bonus credits.", {
                                  key: "ember-qoder-exhausted",
                                  size: 12,
                                  color: "status-warning",
                                  wrap: true,
                              }),
                          ]
                        : []),
                ])
            );
        } else if (!q.active && !q.busy) {
            body.push(ui.text("Sign in with your Qoder account to unlock Qoder models, or sign up with the referral link for free bonus credits.", { key: "ember-qoder-signin-text", size: 13, color: "text-weak", wrap: true }));
        }

        body.push(
            ui.col({ key: "ember-qoder-referral", w: "full", gap: 4, pad: 12, radius: 8, fill: "surface-1" }, [
                ui.text("Bonus credits", { key: "ember-qoder-referral-title", size: 13, weight: "semibold", color: "text-strong" }),
                ui.text("Sign up with the referral link for free bonus credits.", { key: "ember-qoder-referral-text", size: 12, color: "text-weak", wrap: true }),
                ui.button({
                    key: "ember-qoder-referral-open",
                    text: "Open referral link",
                    variant: "neutral",
                    size: "small",
                    onPress: () => openExternal(QODER_REFERRAL_URL),
                }),
            ])
        );

        const actionButtons = [];
        if (!q.active) {
            actionButtons.push(
                ui.button({
                    key: "ember-qoder-signin",
                    text: q.busy ? "Starting..." : "Sign in with Qoder",
                    variant: "primary",
                    size: "small",
                    disabled: q.busy || loading,
                    onPress: () => {
                        task.spawn(async () => {
                            await startQoderLogin();
                        });
                    },
                })
            );
        }
        if (connected) {
            actionButtons.push(
                ui.button({
                    key: "ember-qoder-logout",
                    text: q.busy ? "Signing out..." : "Log out",
                    variant: "ghost",
                    size: "small",
                    disabled: q.busy,
                    onPress: () => {
                        task.spawn(async () => {
                            await logoutQoder();
                        });
                    },
                })
            );
            actionButtons.push(
                ui.button({
                    key: "ember-qoder-switch",
                    text: "Switch account",
                    variant: "neutral",
                    size: "small",
                    disabled: q.busy,
                    onPress: () => {
                        task.spawn(async () => {
                            await switchQoderAccount();
                        });
                    },
                })
            );
        }
        actionButtons.push(
            ui.button({
                key: "ember-qoder-refresh",
                text: loading ? "Refreshing..." : "Refresh",
                variant: "neutral",
                size: "small",
                disabled: loading || q.busy,
                onPress: () => {
                    task.spawn(async () => {
                        await refreshQoder();
                    });
                },
            })
        );
        body.push(
            ui.row({ key: "ember-qoder-actions", w: "full", gap: 8, align: "center", justify: "between" }, [
                ui.row({ key: "ember-qoder-actions-left", gap: 8, align: "center" }, actionButtons),
                ui.button({ key: "ember-qoder-done", text: "Done", variant: "neutral", size: "small", onPress: closeDialog }),
            ])
        );

        return ui.col({ key: "ember-qoder-root", w: "full", gap: 12, maxH: 600, scrollY: true }, body);
    }

    // ---- Network Shield dialog ------------------------------------------------------------

    function renderShieldDialog() {
        changed.Version();
        const eg = state.egress;
        const cfg = eg && eg.config ? eg.config : null;
        const st = eg && eg.state ? eg.state : {};
        const caps = eg && eg.capabilities ? eg.capabilities : {};
        const proxyTest = eg && eg.proxyTest ? eg.proxyTest : null;
        const loading = state.egressLoading;
        const busy = state.egressBusy;
        const body = [];

        body.push(ui.text("Instant Wi-Fi-safe IP protection for oobliterated. Pick a mode, import proxies and rotate the exit IP without leaving the app.", BODY));
        if (state.egressError) body.push(ui.text(state.egressError, { key: "ember-shield-error", size: 12, color: "status-danger", wrap: true }));
        if (loading && !eg) {
            body.push(ui.text("Checking connection…", { key: "ember-shield-loading", size: 13, color: "text-weak" }));
        }
        if (busy) body.push(ui.text("Working: " + busy + "…", { key: "ember-shield-busy", size: 12, color: "text-weak" }));
        if (state.egressNotice) body.push(ui.text(state.egressNotice, { key: "ember-shield-notice", size: 12, color: "text-weak", wrap: true }));

        if (cfg) {
            const proxyCount = Array.isArray(cfg.proxies) ? cfg.proxies.length : 0;
            const burnt = Array.isArray(st.burntIps) ? st.burntIps.length : 0;
            const switchesHour = Array.isArray(st.rotationsLastHour) ? st.rotationsLastHour.length : 0;
            const history = Array.isArray(st.history) ? st.history : [];
            const mode = cfg.mode || "auto";
            body.push(
                ui.col({ key: "ember-shield-status", w: "full", gap: 4, pad: 12, radius: 8, fill: "surface-1" }, [
                    ui.text(`Selected mode: ${MODE_LABELS[mode] || mode} · Active backend: ${st.currentMethod || st.lastProbeMethod || cfg.activeMethod || "direct"}`, {
                        key: "ember-shield-mode-line",
                        size: 13,
                        color: "text-chrome",
                        wrap: true,
                    }),
                    ui.text(
                        `Exit IP: ${st.currentIp || "Unknown"}${st.currentCountry ? " · " + st.currentCountry : ""}${st.currentColo ? " · " + st.currentColo : ""}${st.lastProbeLatencyMs != null ? " · " + st.lastProbeLatencyMs + " ms" : ""}`,
                        { key: "ember-shield-ip-line", size: 13, color: "text-weak", wrap: true }
                    ),
                    ui.text(
                        `Custom proxies: ${proxyCount} · WARP: ${st.warpStatus || (caps.warpConnected ? "connected" : "not connected")} · Switches this hour: ${switchesHour} · Cooldown / burnt cache: ${burnt}`,
                        { key: "ember-shield-stats-line", size: 13, color: "text-weak", wrap: true }
                    ),
                    ...(proxyTest && (proxyTest.running || proxyTest.total > 0)
                        ? [
                              ui.text(
                                  `Proxy test: ${proxyTest.running ? "running" : "idle"} · tested ${proxyTest.tested || 0}/${proxyTest.total || 0} · ok ${proxyTest.okCount || 0} · failed ${proxyTest.failCount || 0}`,
                                  { key: "ember-shield-proxytest", size: 12, color: "text-weak", wrap: true }
                              ),
                          ]
                        : []),
                ])
            );

            body.push(
                ui.col({ key: "ember-shield-modes", w: "full", gap: 6 }, [
                    ui.text("SHIELD MODE", { key: "ember-shield-modes-label", size: 11, weight: "semibold", color: "text-weak" }),
                    ui.row({ key: "ember-shield-modes-row", gap: 6, align: "center", wrap: true }, SHIELD_MODES.map(([value, label]) =>
                        ui.button({
                            key: "ember-shield-mode-" + value,
                            text: label,
                            variant: mode === value ? "primary" : "neutral",
                            size: "small",
                            disabled: Boolean(busy),
                            onPress: () => {
                                task.spawn(async () => {
                                    await setShieldMode(value);
                                });
                            },
                        })
                    )),
                ])
            );

            body.push(
                ui.row({ key: "ember-shield-actions", w: "full", gap: 8, align: "center", wrap: true }, [
                    ui.button({
                        key: "ember-shield-switch-ip",
                        text: busy === "rotate" ? "Switching..." : "Switch IP Now",
                        variant: "primary",
                        size: "small",
                        disabled: Boolean(busy),
                        onPress: () => {
                            task.spawn(async () => {
                                await rotateIpNow();
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-shield-probe",
                        text: "Test Connection",
                        variant: "neutral",
                        size: "small",
                        disabled: Boolean(busy),
                        onPress: () => {
                            task.spawn(async () => {
                                await probeEgressNow(cfg.activeMethod);
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-shield-warp-connect",
                        text: "Connect WARP",
                        variant: "neutral",
                        size: "small",
                        disabled: Boolean(busy),
                        onPress: () => {
                            task.spawn(async () => {
                                await connectWarpNow();
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-shield-warp-disconnect",
                        text: "Disconnect WARP",
                        variant: "ghost",
                        size: "small",
                        disabled: Boolean(busy),
                        onPress: () => {
                            task.spawn(async () => {
                                await disconnectWarpNow();
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-shield-clear-burnt",
                        text: "Clear Cooldowns",
                        variant: "ghost",
                        size: "small",
                        disabled: Boolean(busy),
                        onPress: () => {
                            task.spawn(async () => {
                                await clearBurntNow();
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-shield-clear-history",
                        text: "Clear History",
                        variant: "ghost",
                        size: "small",
                        disabled: Boolean(busy),
                        onPress: () => {
                            task.spawn(async () => {
                                await clearHistoryNow();
                            });
                        },
                    }),
                ])
            );

            if (proxyCount > 0) {
                body.push(
                    ui.col({ key: "ember-shield-proxy-list", w: "full", gap: 4 }, [
                        ui.text("CUSTOM PROXIES", { key: "ember-shield-proxy-list-label", size: 11, weight: "semibold", color: "text-weak" }),
                        ...cfg.proxies.slice(0, 30).map((proxy, index) => {
                            const id = String(proxy.id || index);
                            const status = proxy.lastStatus || "untested";
                            const latency = proxy.lastLatencyMs != null ? " · " + proxy.lastLatencyMs + " ms" : "";
                            const active = index === cfg.activeProxyIndex && Boolean(cfg.activeMethod && cfg.activeMethod === "proxy-pool");
                            return ui.row({ key: "ember-shield-proxy-" + id, w: "full", gap: 8, align: "center" }, [
                                ui.col({ key: "ember-shield-proxy-meta-" + id, gap: 1, grow: 1 }, [
                                    ui.text((active ? "● " : "") + (proxy.label || proxy.url || "Proxy " + (index + 1)), {
                                        key: "ember-shield-proxy-name-" + id,
                                        size: 12,
                                        color: "text-chrome",
                                        wrap: true,
                                    }),
                                    ui.text(status + latency + (proxy.lastError ? " · " + String(proxy.lastError).slice(0, 80) : ""), {
                                        key: "ember-shield-proxy-status-" + id,
                                        size: 11,
                                        color: "text-weak",
                                        wrap: true,
                                    }),
                                ]),
                            ]);
                        }),
                    ])
                );
            }

            body.push(
                ui.row({ key: "ember-shield-proxy-test-row", w: "full", gap: 8, align: "center", wrap: true }, [
                    ui.button({
                        key: "ember-shield-test-proxies",
                        text: proxyTest && proxyTest.running ? "Testing proxies..." : "Test Proxies",
                        variant: "neutral",
                        size: "small",
                        disabled: Boolean(busy) || proxyCount === 0,
                        onPress: () => {
                            task.spawn(async () => {
                                await testProxiesNow();
                            });
                        },
                    }),
                    ui.button({
                        key: "ember-shield-cancel-proxies",
                        text: "Cancel Proxy Test",
                        variant: "ghost",
                        size: "small",
                        disabled: Boolean(busy) || !(proxyTest && proxyTest.running),
                        onPress: () => {
                            task.spawn(async () => {
                                await cancelProxyTestsNow();
                            });
                        },
                    }),
                ])
            );

            body.push(
                ui.col({ key: "ember-shield-import", w: "full", gap: 6 }, [
                    ui.text("IMPORT PROXIES", { key: "ember-shield-import-label", size: 11, weight: "semibold", color: "text-weak" }),
                    ui.field({
                        key: "ember-shield-proxy-field",
                        editor: proxyBulkEditor,
                        multiline: true,
                        mono: true,
                        placeholder: "socks5h://user:pass@host:port\nhttp://host:port\n(one proxy per line)",
                        w: "full",
                        h: 90,
                    }),
                    ui.button({
                        key: "ember-shield-import-btn",
                        text: busy === "importProxies" ? "Importing..." : "Import proxies",
                        variant: "neutral",
                        size: "small",
                        disabled: Boolean(busy) || proxyBulkEditor.Text().trim().length === 0,
                        onPress: () => {
                            task.spawn(async () => {
                                await importProxiesNow();
                            });
                        },
                    }),
                ])
            );

            body.push(
                ui.col({ key: "ember-shield-history", w: "full", gap: 4 }, [
                    ui.text("RECENT SWITCHES", { key: "ember-shield-history-label", size: 11, weight: "semibold", color: "text-weak" }),
                    ...(history.length === 0
                        ? [ui.text("No recent switches yet.", { key: "ember-shield-history-empty", size: 12, color: "text-weak" })]
                        : history.slice(0, 6).map((item, i) =>
                              ui.text(
                                  `${item.reason || "rotation"} · ${item.fromIp || "?"} → ${item.toIp || "?"}${item.detail ? " · " + item.detail : ""}`,
                                  { key: "ember-shield-history-" + (item.id || i), size: 12, color: "text-weak", wrap: true }
                              )
                          )),
                ])
            );
        }

        body.push(
            ui.row({ key: "ember-shield-footer", w: "full", gap: 8, align: "center", justify: "end" }, [
                ui.button({
                    key: "ember-shield-refresh",
                    text: loading ? "Refreshing..." : "Refresh",
                    variant: "neutral",
                    size: "small",
                    disabled: loading || Boolean(busy),
                    onPress: spawnLoadEgress,
                }),
                ui.button({ key: "ember-shield-done", text: "Done", variant: "neutral", size: "small", onPress: closeDialog }),
            ])
        );
        return ui.col({ key: "ember-shield-root", w: "full", gap: 12, maxH: 600, scrollY: true }, body);
    }

    // ---- Auto JB editor dialog ------------------------------------------------------------

    function renderAutoJbDialog() {
        changed.Version();
        const info = state.autoJb;
        const s = state.status;
        const enabled = info ? Boolean(info.enabled) : Boolean(s && s.autoJb);
        const alwaysAdopt = info ? Boolean(info.alwaysAdopt) : false;
        const content = autoJbEditor.Text();
        const max = info && typeof info.max === "number" ? info.max : 750000;
        const busy = Boolean(state.action);
        const presets = autoJbPresets();
        const body = [];

        body.push(ui.text("When enabled, these instructions replace workspace AGENTS.md on every request. Auto JB is enforced across models, wires and workers.", BODY));
        if (state.autoJbLoading && !info) {
            body.push(ui.text("Loading Auto JB instructions…", { key: "ember-autojb-loading", size: 13, color: "text-weak" }));
        }
        if (state.autoJbError) body.push(ui.text(state.autoJbError, { key: "ember-autojb-error", size: 12, color: "status-danger", wrap: true }));
        if (state.autoJbSaved) body.push(ui.text(state.autoJbSaved, { key: "ember-autojb-saved", size: 12, color: "status-success", wrap: true }));

        body.push(
            ui.col({ key: "ember-autojb-switches", w: "full", gap: 10 }, [
                ui.switch({
                    key: "ember-autojb-enabled-switch",
                    label: "Auto JB enabled",
                    checked: enabled,
                    disabled: busy || !info,
                    onChange: (event) => {
                        const next = event.checked === true;
                        task.spawn(async () => {
                            await setAutoJbEnabled(next);
                        });
                    },
                }),
                ui.switch({
                    key: "ember-autojb-adopt-switch",
                    label: "Always adopt (all models, wires & workers)",
                    checked: alwaysAdopt,
                    disabled: busy || !info,
                    onChange: (event) => {
                        const next = event.checked === true;
                        task.spawn(async () => {
                            await setAutoJbAlwaysAdopt(next);
                        });
                    },
                }),
            ])
        );
        body.push(
            ui.text("Enforces Auto JB when ON across every provider, Freebuff/FreeCode wire, Qoder, and Multi-Agent worker.", {
                key: "ember-autojb-adopt-help",
                size: 12,
                color: "text-weak",
                wrap: true,
            })
        );

        body.push(
            ui.field({
                key: "autojb-editor-field",
                editor: autoJbEditor,
                multiline: true,
                mono: true,
                lineNumbers: true,
                placeholder: "Enter your custom Auto JB system instructions",
                w: "full",
                h: 280,
            })
        );
        body.push(
            ui.row({ key: "ember-autojb-meta", w: "full", gap: 8, align: "center", justify: "between" }, [
                ui.text(
                    `${content.trim().length > 0 ? "Custom instructions active" : "Default instructions active"} · ${content.length} / ${max} chars`,
                    { key: "ember-autojb-count", size: 12, color: "text-weak", wrap: true }
                ),
                ui.text(enabled ? "ON" : "OFF", { key: "ember-autojb-state", size: 12, weight: "semibold", color: enabled ? "status-success" : "text-weak" }),
            ])
        );
        body.push(
            ui.row({ key: "ember-autojb-actions", w: "full", gap: 8, align: "center", wrap: true }, [
                ui.button({
                    key: "ember-autojb-save",
                    text: busy && state.action === "autojb:save" ? "Saving..." : "Save Instructions",
                    variant: "primary",
                    size: "small",
                    disabled: busy,
                    onPress: () => {
                        task.spawn(async () => {
                            await saveAutoJb(false);
                        });
                    },
                }),
                ui.button({
                    key: "ember-autojb-save-enable",
                    text: busy && state.action === "autojb:save-enable" ? "Saving..." : "Save & Enable",
                    variant: "neutral",
                    size: "small",
                    disabled: busy,
                    onPress: () => {
                        task.spawn(async () => {
                            await saveAutoJbAndEnable();
                        });
                    },
                }),
                ui.button({
                    key: "ember-autojb-reset",
                    text: "Reset to Default",
                    variant: "ghost",
                    size: "small",
                    disabled: busy,
                    onPress: () => {
                        task.spawn(async () => {
                            await saveAutoJb(true);
                        });
                    },
                }),
                ui.button({
                    key: "ember-autojb-ojb",
                    text: "ojailbreaks.com",
                    variant: "ghost",
                    size: "small",
                    onPress: () => openExternal("https://ojailbreaks.com"),
                }),
            ])
        );

        const presetKids = [ui.text("PRESETS", { key: "ember-autojb-presets-label", size: 11, weight: "semibold", color: "text-weak" })];
        if (presets.length === 0) {
            presetKids.push(ui.text("No custom presets saved yet.", { key: "ember-autojb-presets-empty", size: 12, color: "text-weak" }));
        } else {
            presets.forEach((preset) => {
                presetKids.push(
                    ui.row({ key: "ember-autojb-preset-" + preset.name, w: "full", gap: 8, align: "center" }, [
                        ui.button({
                            key: "ember-autojb-preset-load-" + preset.name,
                            text: preset.name,
                            variant: "neutral",
                            size: "small",
                            grow: 1,
                            onPress: () => loadPresetIntoEditor(preset),
                        }),
                        ui.button({
                            key: "ember-autojb-preset-del-" + preset.name,
                            text: "Delete",
                            variant: "ghost",
                            size: "small",
                            onPress: () => deleteAutoJbPreset(preset.name),
                        }),
                    ])
                );
            });
        }
        presetKids.push(
            ui.button({
                key: "ember-autojb-preset-save",
                text: "+ Save as preset",
                variant: "neutral",
                size: "small",
                onPress: () => {
                    task.spawn(async () => {
                        await saveAutoJbPreset();
                    });
                },
            })
        );
        body.push(ui.col({ key: "ember-autojb-presets", w: "full", gap: 6 }, presetKids));
        body.push(
            ui.row({ key: "ember-autojb-footer", w: "full", gap: 8, align: "center", justify: "between" }, [
                ui.button({
                    key: "ember-autojb-reload",
                    text: state.autoJbLoading ? "Loading..." : "Reload from server",
                    variant: "ghost",
                    size: "small",
                    disabled: state.autoJbLoading || busy,
                    onPress: spawnLoadAutoJb,
                }),
                ui.button({ key: "ember-autojb-done", text: "Done", variant: "neutral", size: "small", onPress: closeDialog }),
            ])
        );
        return ui.col({ key: "ember-autojb-root", w: "full", gap: 12, maxH: 620, scrollY: true }, body);
    }

    // ---- Chats transfer dialog ------------------------------------------------------------

    function renderChatsDialog() {
        changed.Version();
        const chat = state.chats;
        const sources = chat.sources && Array.isArray(chat.sources.sources) ? chat.sources.sources : [];
        const pathText = chatPathEditor.Text();
        const busy = Boolean(chat.busy);
        const body = [];

        body.push(ui.text("Move chats between OpenCode / oobliterated and EmberCode. Export a portable .json backup or import a .json / .db file.", BODY));
        if (chat.error) body.push(ui.text(chat.error, { key: "ember-chats-error", size: 12, color: "status-danger", wrap: true }));
        if (chat.notice) body.push(ui.text(chat.notice, { key: "ember-chats-notice", size: 12, color: "text-weak", wrap: true }));

        body.push(
            ui.col({ key: "ember-chats-export", w: "full", gap: 8, pad: 12, radius: 8, fill: "surface-1" }, [
                ui.text("EXPORT EVERYTHING", { key: "ember-chats-export-label", size: 11, weight: "semibold", color: "text-weak" }),
                ui.text("Exports all chats as a portable oobliterated-chats-v1 JSON backup, sanitized (credentials removed), into the downloads folder.", {
                    key: "ember-chats-export-text",
                    size: 12,
                    color: "text-weak",
                    wrap: true,
                }),
                ui.row({ key: "ember-chats-export-actions", gap: 8, align: "center" }, [
                    ui.button({
                        key: "ember-chats-export-btn",
                        text: chat.busy === "export" ? "Exporting..." : "Export everything",
                        variant: "primary",
                        size: "small",
                        disabled: busy,
                        onPress: () => {
                            task.spawn(async () => {
                                await exportAllChats();
                            });
                        },
                    }),
                    ...(chat.lastExport && chat.lastExport.path
                        ? [
                              ui.button({
                                  key: "ember-chats-reveal",
                                  text: "Reveal export",
                                  variant: "ghost",
                                  size: "small",
                                  onPress: () => {
                                      try {
                                          if (System && typeof System.Reveal === "function") System.Reveal(chat.lastExport.path);
                                      } catch (_) {}
                                  },
                              }),
                          ]
                        : []),
                ]),
            ])
        );

        body.push(
            ui.col({ key: "ember-chats-import", w: "full", gap: 8, pad: 12, radius: 8, fill: "surface-1" }, [
                ui.text("IMPORT A FILE", { key: "ember-chats-import-label", size: 11, weight: "semibold", color: "text-weak" }),
                ui.text("Enter the absolute path of a .json backup or an OpenCode / oobliterated .db SQLite database.", {
                    key: "ember-chats-import-text",
                    size: 12,
                    color: "text-weak",
                    wrap: true,
                }),
                ui.field({
                    key: "chats-path-field",
                    editor: chatPathEditor,
                    placeholder: "/path/to/oobliterated-chats-….json or opencode.db",
                    w: "full",
                    dir: "ltr",
                }),
                ui.button({
                    key: "ember-chats-import-btn",
                    text: chat.busy === "import" ? "Importing..." : "Import file",
                    variant: "primary",
                    size: "small",
                    disabled: busy || pathText.trim().length === 0,
                    onPress: () => {
                        task.spawn(async () => {
                            await importChatFile();
                        });
                    },
                }),
            ])
        );

        body.push(
            ui.col({ key: "ember-chats-sources", w: "full", gap: 6 }, [
                ui.text("DETECTED DATABASES", { key: "ember-chats-sources-label", size: 11, weight: "semibold", color: "text-weak" }),
                ...(chat.loading && !chat.sources
                    ? [ui.text("Scanning for OpenCode / oobliterated databases…", { key: "ember-chats-scanning", size: 12, color: "text-weak" })]
                    : sources.length === 0
                      ? [ui.text("No other OpenCode / oobliterated chat databases found.", { key: "ember-chats-no-sources", size: 12, color: "text-weak", wrap: true })]
                      : sources.slice(0, 12).map((source) => {
                            const key = String(source.id || source.path || source.name);
                            return ui.box(
                                { key: "ember-chats-source-" + key, w: "full", pad: 10, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1 },
                                [
                                    ui.row({ key: "ember-chats-source-row-" + key, w: "full", gap: 8, align: "center" }, [
                                        ui.col({ key: "ember-chats-source-meta-" + key, gap: 2, grow: 1 }, [
                                            ui.text(source.label || source.name || "Database", {
                                                key: "ember-chats-source-name-" + key,
                                                size: 13,
                                                weight: "semibold",
                                                color: "text-strong",
                                                wrap: true,
                                            }),
                                            ui.text(
                                                `${source.newSessions || 0} new of ${source.totalSessions || 0} chats · ${source.schema || "sqlite"}${source.path ? " · " + source.path : ""}`,
                                                { key: "ember-chats-source-detail-" + key, size: 11, color: "text-weak", wrap: true }
                                            ),
                                        ]),
                                        ui.button({
                                            key: "ember-chats-source-import-" + key,
                                            text: "Import DB",
                                            variant: "neutral",
                                            size: "small",
                                            disabled: busy || !source.path,
                                            onPress: () => {
                                                task.spawn(async () => {
                                                    await importChatSource(source);
                                                });
                                            },
                                        }),
                                    ]),
                                ]
                            );
                        })),
                ...(chat.sources && chat.sources.currentDbPath
                    ? [
                          ui.text(`Current database: ${chat.sources.currentDbPath} · ${chat.sources.currentSessionCount || 0} chats`, {
                              key: "ember-chats-current",
                              size: 11,
                              color: "text-weak",
                              wrap: true,
                          }),
                      ]
                    : []),
            ])
        );

        body.push(
            ui.row({ key: "ember-chats-footer", w: "full", gap: 8, align: "center", justify: "end" }, [
                ui.button({
                    key: "ember-chats-refresh",
                    text: chat.loading ? "Scanning..." : "Refresh",
                    variant: "neutral",
                    size: "small",
                    disabled: chat.loading || busy,
                    onPress: spawnLoadChatsSources,
                }),
                ui.button({ key: "ember-chats-done", text: "Done", variant: "neutral", size: "small", onPress: closeDialog }),
            ])
        );
        return ui.col({ key: "ember-chats-root", w: "full", gap: 12, maxH: 620, scrollY: true }, body);
    }

    // ---- Accounts popover -----------------------------------------------------------------

    function openAccountsMenu() {
        try {
            if (!Popover) return;
            const spec = {
                id: "accounts-menu-pop",
                anchorKey: "ember-accounts-trigger",
                triggerKey: "ember-accounts-trigger",
                side: "top",
                align: "start",
            };
            if (typeof Popover.Toggle === "function") Popover.Toggle(spec);
            else if (typeof Popover.Open === "function") Popover.Open(spec);
        } catch (_) {}
    }

    function popoverRow(provider) {
        const title = PROVIDER_TITLES[provider];
        const connected = providerConnected(provider);
        return ui.row(
            {
                key: "ember-pop-" + provider,
                w: "full",
                gap: 8,
                align: "center",
                px: 10,
                py: 8,
                radius: 6,
                hover: "surface-hover",
                onPress: () => openDialog(PROVIDER_DIALOGS[provider]),
                role: "button",
                label: title,
            },
            [
                ui.icon("shield", { key: "ember-pop-" + provider + "-icon", size: 16, color: connected ? "status-success" : "icon-weak" }),
                ui.col({ key: "ember-pop-" + provider + "-meta", gap: 1, grow: 1 }, [
                    ui.text(title, { key: "ember-pop-" + provider + "-title", size: 13, weight: "semibold", color: "text-chrome" }),
                    ui.text(popoverDetail(provider), { key: "ember-pop-" + provider + "-detail", size: 11, color: "text-weak", wrap: true }),
                ]),
            ]
        );
    }

    function renderAccountsPopover() {
        changed.Version();
        return ui.col({ key: "ember-accounts-popover", w: "full", gap: 4, pad: 6 }, [
            ...["freebuff", "freecode", "freepi", "qoder"].map((provider) => popoverRow(provider)),
            ui.divider({ key: "ember-pop-divider" }),
            ui.row({ key: "ember-pop-footer", w: "full", gap: 6, align: "center" }, [
                ui.button({
                    key: "ember-pop-shield",
                    text: "Network Shield",
                    variant: "ghost",
                    size: "small",
                    grow: 1,
                    onPress: () => openDialog("dlg-shield"),
                }),
                ui.button({
                    key: "ember-pop-autojb",
                    text: "Auto JB",
                    variant: "ghost",
                    size: "small",
                    grow: 1,
                    onPress: () => openDialog("dlg-autojb"),
                }),
                ui.button({
                    key: "ember-pop-settings",
                    text: "Settings",
                    variant: "neutral",
                    size: "small",
                    grow: 1,
                    onPress: () => {
                        try {
                            if (Popover) Popover.Close();
                        } catch (_) {}
                        try {
                            if (Layout && typeof Layout.OpenSettings === "function") Layout.OpenSettings("embercode");
                        } catch (_) {}
                    },
                }),
            ]),
        ]);
    }

    // ---- Dialogs, popover and commands ----------------------------------------------------

    function registerAccountSurfaces() {
        ctx.AddDialog({
            id: "dlg-freebuff",
            title: "Freebuff",
            size: "tall",
            render: () => renderProviderDialog("freebuff"),
        });
        ctx.AddDialog({
            id: "fc-dialog",
            title: "FreeCode Account",
            size: "tall",
            render: () => renderProviderDialog("freecode"),
        });
        ctx.AddDialog({
            id: "fp-dialog",
            title: "FreePi Account",
            size: "tall",
            render: () => renderProviderDialog("freepi"),
        });
        ctx.AddDialog({
            id: "dlg-qoder",
            title: "Qoder Account",
            size: "large",
            render: () => renderQoderDialog(),
        });
        ctx.AddDialog({
            id: "dlg-shield",
            title: "Network Shield & WARP Proxy",
            size: "tall",
            render: () => renderShieldDialog(),
        });
        ctx.AddDialog({
            id: "dlg-autojb",
            title: "Auto JB Instructions",
            size: "large",
            render: () => renderAutoJbDialog(),
        });
        ctx.AddDialog({
            id: "chats-dlg",
            title: "Import & Export Chats",
            size: "tall",
            render: () => renderChatsDialog(),
        });
        ctx.AddPopover({
            id: "accounts-menu-pop",
            title: "Account usage limits",
            width: 340,
            render: () => renderAccountsPopover(),
        });

        const addCommand = (id, title, run, extra) =>
            ctx.AddCommand(
                Object.assign(
                    {
                        id,
                        title: "EmberCode: " + title,
                        description: "EmberCode account and limit-avoidance tools",
                        group: "EmberCode",
                        run,
                    },
                    extra || {}
                )
            );
        addCommand("freebuff", "Freebuff Account", () => openDialog("dlg-freebuff"), { slash: { name: "freebuff" } });
        addCommand("freecode", "FreeCode Account (freecode.sh)", () => openDialog("fc-dialog"), { slash: { name: "freecode" } });
        addCommand("freepi", "FreePi Account (freepi.ai)", () => openDialog("fp-dialog"), { slash: { name: "freepi" } });
        addCommand("qoder", "Qoder Account", () => openDialog("dlg-qoder"), { slash: { name: "qoder" } });
        addCommand("shield", "Network Shield & WARP Proxy", () => openDialog("dlg-shield"), { slash: { name: "shield" } });
        addCommand("rotate", "Switch Exit IP", () => {
            task.spawn(async () => {
                await rotateIpNow();
            });
        }, { slash: { name: "rotate-ip" } });
        addCommand("reset", "Reset Counters", () => {
            task.spawn(async () => {
                await confirmResetCounters();
            });
        }, { slash: { name: "reset-counters" } });
        addCommand("auto-jb", "Toggle Auto JB", () => {
            task.spawn(async () => {
                await toggleAutoJb();
            });
        }, { slash: { name: "autojb" } });
        addCommand("auto-jb-edit", "Edit Auto JB Instructions", () => openDialog("dlg-autojb"), { slash: { name: "autojb-edit" } });
        addCommand("import-chats", "Import Chats", () => openDialog("chats-dlg"), { slash: { name: "import-chats" } });
        addCommand("export-chats", "Export Chats Backup (.json)", () => {
            task.spawn(async () => {
                await exportAllChats();
            });
        }, { slash: { name: "export-chats" } });
        addCommand("settings", "Open Settings", () => {
            try {
                if (Layout && typeof Layout.OpenSettings === "function") Layout.OpenSettings("embercode");
            } catch (_) {}
        });
    }

    registerAccountSurfaces();

    // ---- Official appearance (Aurora dark palette) ---------------------------------------
    ctx.AddTheme({
        id: "aurora",
        name: "Aurora",
        light: { overrides: AURORA_DARK_V1, v2Overrides: AURORA_DARK_V2 },
        dark: { overrides: AURORA_DARK_V1, v2Overrides: AURORA_DARK_V2 },
    });

    // ---- Official navigation sidebar -----------------------------------------------------
    // The shell draws its own New/Home/Search/Automations above the project list. We reserve
    // exactly enough vertical space for the fork's navigation with a spacer section and paint
    // the official sidebar header, session pill and destination rows over it.
    const OPEN_PAGE = (id) => () => {
        state.page = id;
        changed.Fire();
    };
    const RUN = (id) => () => {
        try {
            if (Commands) Commands.Run(id);
        } catch (_) {}
    };

    // Layout is authored in the official screenshot's physical pixels (1536x864 capture) and
    // converted to plugin logical points for the 1.25x dev window.
    const SCALE = 1 / 1.25;
    const P = (px) => Math.round(px * SCALE * 100) / 100;

    function sidebarNavRow(id, label, icon, onPress, active, topPx) {
        return ui.box(
            {
                key: "ember-ov-nav-" + id,
                pin: { left: P(12), top: P(topPx) },
                w: P(284),
                h: P(34),
            },
            [
                ui.row(
                    {
                        key: "ember-nav-" + id,
                        w: "full",
                        h: "full",
                        radius: 7,
                        pl: P(12),
                        gap: P(11),
                        align: "center",
                        fill: active ? ui.hex("#191b1f") : ui.hex("#0c0e12"),
                        hover: ui.hex("#191b1f"),
                        onPress,
                        role: "button",
                        label,
                    },
                    [
                        ui.icon(icon, { size: P(20), shrink: false, color: active ? ui.hex("#f2f4f8") : ui.hex("#97999d") }),
                        ui.text(label, {
                            size: P(15),
                            weight: "medium",
                            color: active ? ui.hex("#f2f4f8") : ui.hex("#97999d"),
                        }),
                    ]
                ),
            ]
        );
    }

    function renderSidebarOverlay() {
        let route = {};
        try {
            if (App && typeof App.Route === "function") route = App.Route() || {};
        } catch (_) {}
        const routeKind = route.kind || "";
        const settingsPage = route.settingsPage || "";
        if (state.lastRoute !== routeKind) {
            state.lastRoute = routeKind;
            try { console.log("[embercode] route " + JSON.stringify(routeKind)); } catch (_) {}
        }
        // A destination overlay closes as soon as a session or draft is opened.
        if (state.page && (routeKind === "session" || routeKind === "draft")) {
            state.page = "";
            state.menu = false;
            try { changed.Fire(); } catch (_) {}
        }
        // The official build keeps its sidebar visible on the settings surface too.

        const iconButton = (id, icon, onPress, sizePx) =>
            ui.row(
                {
                    key: "ember-ov-" + id,
                    w: P(sizePx || 26),
                    h: P(sizePx || 26),
                    center: true,
                    radius: 5,
                    hover: ui.hex("#191b1f"),
                    onPress,
                    role: "button",
                    label: id,
                },
                [ui.icon(icon, { size: P(18), color: ui.hex("#c6c8cc") })]
            );

        const goHome = () => {
            state.page = "";
            changed.Fire();
            try {
                if (Commands) Commands.Run("home");
            } catch (_) {}
        };
        const nav = [
            ["home", "Home", "ember-home", goHome, 124],
            ["agents", "Multi Agents", "ember-agents", OPEN_PAGE("agents"), 163],
            ["usage", "Usage", "ember-usage", OPEN_PAGE("usage"), 202],
            ["leaderboard", "Leaderboard", "ember-leaderboard", OPEN_PAGE("leaderboard"), 241],
            ["skills", "Skills", "ember-skills", OPEN_PAGE("skills"), 279],
        ];

        // Official project grouping: folder header + nested session rows, painted over the
        // native (flat/localised) project list.
        function projectNodes() {
            let raw = [];
            try {
                raw = Sessions.List({}) || [];
            } catch (_) {}
            if (!Array.isArray(raw)) raw = (raw && (raw.items || raw.sessions)) || [];
            const list = raw.filter((s) => s && !s.parentId && s.directory);
            const groups = [];
            const index = new Map();
            for (const s of list) {
                let g = index.get(s.directory);
                if (!g) {
                    g = {
                        directory: s.directory,
                        name: s.directory.split("/").filter(Boolean).pop() || s.directory,
                        sessions: [],
                    };
                    index.set(s.directory, g);
                    groups.push(g);
                }
                g.sessions.push(s);
            }
            if (!groups.length) return [];
            let routedId = "";
            try {
                routedId = ((App.Route() || {}).sessionId) || "";
            } catch (_) {}
            const nodes = [];
            let y = 370;
            let firstSessionPlaced = false;
            groups.slice(0, 5).forEach((g, gi) => {
                const open = gi === 0;
                const hy = y;
                nodes.push(
                    ui.box(
                        {
                            key: "ember-ov-pfolder-" + gi,
                            pin: { left: P(25), top: P(hy + 6) },
                            w: P(18),
                            h: P(16),
                        },
                        [ui.icon("ember-folder", { size: P(18), shrink: false, color: ui.hex("#97999d") })]
                    )
                );
                nodes.push(
                    ui.box(
                        {
                            key: "ember-ov-pname-" + gi,
                            pin: { left: P(55), top: P(hy + 2) },
                            h: P(20),
                        },
                        [
                            ui.row({ key: "ember-ov-pnamerow-" + gi, gap: P(11), align: "center" }, [
                                ui.text(g.name, { size: P(16), weight: "semibold", color: ui.hex("#f2f4f8") }),
                                ui.icon(open ? "ember-chevron-down" : "ember-chevron-right", {
                                    size: P(10),
                                    shrink: false,
                                    color: ui.hex("#86888b"),
                                }),
                            ]),
                        ]
                    )
                );
                if (open) {
                    nodes.push(
                        ui.box(
                            {
                                key: "ember-ov-pfilter-" + gi,
                                pin: { left: P(239), top: P(hy + 10) },
                                w: P(13),
                                h: P(9),
                            },
                            [ui.icon("ember-filter", { size: P(13), shrink: false, color: ui.hex("#97999d") })]
                        )
                    );
                    nodes.push(
                        ui.box(
                            {
                                key: "ember-ov-pplus-" + gi,
                                pin: { left: P(271), top: P(hy + 8) },
                                w: P(14),
                                h: P(14),
                            },
                            [ui.icon("ember-plus-s", { size: P(14), shrink: false, color: ui.hex("#929498") })]
                        )
                    );
                    let sy = hy + 35;
                    const shown = g.sessions.slice(0, 4);
                    shown.forEach((s, si) => {
                        const selected = routedId ? routedId === s.id : !firstSessionPlaced;
                        if (!routedId) firstSessionPlaced = true;
                        nodes.push(
                            ui.box(
                                {
                                    key: "ember-ov-session-" + gi + "-" + si,
                                    pin: { left: P(14), top: P(sy) },
                                    w: P(282),
                                    h: P(38),
                                },
                                [
                                    ui.row(
                                        {
                                            key: "ember-ov-sessionrow-" + gi + "-" + si,
                                            w: "full",
                                            h: "full",
                                            radius: 7,
                                            pl: P(12),
                                            gap: P(12),
                                            align: "center",
                                            fill: selected ? ui.hex("#191b1f") : ui.hex("#0c0e12"),
                                            hover: ui.hex("#191b1f"),
                                            onPress: () => {
                                                state.page = "";
                                                state.menu = false;
                                                try {
                                                    if (Tabs) Tabs.Open({ sessionId: s.id });
                                                } catch (_) {}
                                                try { changed.Fire(); } catch (_) {}
                                            },
                                            role: "button",
                                            label: s.title || "Session",
                                        },
                                        [
                                            ui.icon("ember-dots", { size: P(16), shrink: false, color: ui.hex("#8b8d91") }),
                                            ui.text(s.title || "Session", {
                                                size: P(15),
                                                weight: "medium",
                                                color: ui.hex("#f2f4f8"),
                                            }),
                                        ]
                                    ),
                                ]
                            )
                        );
                        sy += 41;
                    });
                    y = sy - 41 + 38 + 15;
                } else {
                    nodes.push(
                        ui.box(
                            {
                                key: "ember-ov-pcount-" + gi,
                                pin: { left: P(277), top: P(hy + 4) },
                                h: P(20),
                            },
                            [
                                ui.text(String(g.sessions.length), {
                                    size: P(15),
                                    color: ui.hex("#86888c"),
                                }),
                            ]
                        )
                    );
                    y = hy + 47;
                }
            });
            return nodes;
        }

        // ---- Full-screen destination pages (official sidebar views) -----------------------
        function pinText(key, s, x, y, opts, w) {
            return ui.box(
                { key, pin: { left: P(x), top: P(y) }, ...(w ? { w: P(w) } : {}) },
                [ui.text(s, opts)]
            );
        }
        function tabsRow(key, top, items, active, onSelect) {
            return ui.box(
                { key, pin: { left: P(690), top: P(top) }, h: P(40) },
                [
                    ui.row({ key: key + "-row", gap: P(10), align: "center" }, items.map((label, i) => {
                        const on = i === active;
                        return ui.box(
                            {
                                key: key + "-t-" + i,
                                h: P(34),
                                px: P(15),
                                center: true,
                                radius: 8,
                                fill: on ? ui.hex("#212327") : ui.hex("#0a0c10"),
                                hover: ui.hex("#191b1f"),
                                onPress: () => {
                                    if (onSelect) onSelect(i);
                                },
                                role: "button",
                                label,
                            },
                            [ui.text(label, { size: P(15), weight: on ? "semibold" : "regular", color: on ? ui.hex("#f2f4f8") : ui.hex("#97999d") })]
                        );
                    })),
                ]
            );
        }
        function destinationNodes() {
            if (!state.page) return [];
            const nodes = [];
            nodes.push(
                ui.box({
                    key: "ember-page-cover",
                    pin: { left: P(308), top: 0, right: 0, bottom: 0 },
                    fill: ui.hex("#0a0c10"),
                })
            );
            const H = { size: P(24), weight: "semibold", color: ui.hex("#f2f4f8") };
            const MUT = { size: P(15), color: ui.hex("#97999d") };
            if (state.page === "usage") {
                const usageTab = state.tab.usage || 1;
                const USAGE = [
                    { tokens: "2,4M", cached: "+ 71M cached", days: "2" },
                    { tokens: "11,5M", cached: "+ 339M cached", days: "3" },
                    { tokens: "14,8M", cached: "+ 512M cached", days: "5" },
                ];
                const usage = USAGE[usageTab] || USAGE[1];
                nodes.push(pinText("ember-usage-h", "Usage", 678, 112, H));
                nodes.push(
                    tabsRow("ember-usage-tabs", 168, ["This week", "This month", "All time"], usageTab, (i) => {
                        state.tab.usage = i;
                        changed.Fire();
                    })
                );
                nodes.push(
                    ui.box({ key: "ember-usage-card1", pin: { left: P(678), top: P(242) }, w: P(838), h: P(128), radius: 10, fill: ui.hex("#111317") })
                );
                nodes.push(pinText("ember-usage-l1", "Tokens", 708, 268, MUT));
                nodes.push(pinText("ember-usage-v1", usage.tokens, 706, 294, { size: P(36), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-usage-c1", usage.cached, 708, 348, { size: P(14), color: ui.hex("#8b8e93") }));
                nodes.push(pinText("ember-usage-l2", "Days used", 1156, 268, MUT));
                nodes.push(pinText("ember-usage-v2", usage.days, 1156, 304, { size: P(36), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-usage-mh", "Models", 678, 478, { size: P(18), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(
                    ui.box({ key: "ember-usage-card2", pin: { left: P(678), top: P(512) }, w: P(838), h: P(300), radius: 10, fill: ui.hex("#111317") })
                );
                const models = [
                    ["DeepSeek V4.1 Flash 1214 Free", 100],
                    ["Muse Ember 1.1 Free", 84],
                    ["DeepSeek V4.1 Flash 1214 (limited capa…", 68],
                    ["Particle-1 (FreePi)", 9],
                ];
                models.forEach(([name, pct], i) => {
                    const rowY = 544 + i * 58;
                    nodes.push(pinText("ember-usage-m-" + i, name, 708, rowY, { size: P(16), color: ui.hex("#c6c8cc") }));
                    nodes.push(
                        ui.box({ key: "ember-usage-track-" + i, pin: { left: P(1180), top: P(rowY + 4) }, w: P(300), h: P(10), radius: 5, fill: ui.hex("#1f2125") })
                    );
                    nodes.push(
                        ui.box({ key: "ember-usage-bar-" + i, pin: { left: P(1180), top: P(rowY + 4) }, w: P(Math.round(300 * pct / 100)), h: P(10), radius: 5, fill: ui.hex("#baf600") })
                    );
                });
            } else if (state.page === "leaderboard") {
                nodes.push(pinText("ember-lb-h", "Leaderboard", 678, 112, H));
                nodes.push(
                    pinText(
                        "ember-lb-sub",
                        "Global Top 25 ranked by total tokens used — your rank is pinned below if outside top 25.",
                        678,
                        154,
                        { size: P(16), color: ui.hex("#97999d") },
                        830
                    )
                );
                const lbTab = state.tab.lb || 1;
                const LB = [
                    { label: "TODAY'S LEADERS", first: "12,4M", second: "11,1M", volume: "182,4M tokens" },
                    { label: "THIS WEEK'S LEADERS", first: "102,2M", second: "96,3M", volume: "1,3B tokens" },
                    { label: "THIS MONTH'S LEADERS", first: "402,2M", second: "356,3M", volume: "4,9B tokens" },
                    { label: "ALL-TIME LEADERS", first: "1,2B", second: "1,1B", volume: "14,8B tokens" },
                ];
                const lb = LB[lbTab] || LB[1];
                nodes.push(
                    tabsRow("ember-lb-tabs", 200, ["Today", "This week", "This month", "All time"], lbTab, (i) => {
                        state.tab.lb = i;
                        changed.Fire();
                    })
                );
                nodes.push(
                    ui.box({ key: "ember-lb-join", pin: { left: P(678), top: P(258) }, w: P(838), h: P(94), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-input", pin: { left: P(698), top: P(278) }, w: P(520), h: P(40), radius: 8, fill: ui.hex("#0a0c10"), border: ui.hex("#2e3033"), borderWidth: 1, px: P(14), align: "center" },
                        [ui.text("Your name on the board", { size: P(15), color: ui.hex("#797c81") })]
                    )
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-joinbtn", pin: { left: P(1234), top: P(278) }, w: P(84), h: P(40), radius: 8, fill: ui.hex("#212327"), center: true, onPress: () => {}, role: "button", label: "Join" },
                        [ui.text("Join", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") })]
                    )
                );
                nodes.push(pinText("ember-lb-cap", "Everyone sees your name, tokens and days used. Nothing else is sent.", 698, 330, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-c1", pin: { left: P(678), top: P(378) }, w: P(433), h: P(106), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(pinText("ember-lb-c1l", lb.label, 700, 396, { size: P(12), weight: "semibold", color: ui.hex("#97999d") }));
                nodes.push(pinText("ember-lb-c1n", "wanwinkle", 700, 420, { size: P(20), weight: "semibold", color: ui.hex("#f0c93a") }));
                nodes.push(pinText("ember-lb-c1s", "#1 · " + lb.first + " tokens", 700, 450, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-c2", pin: { left: P(1125), top: P(378) }, w: P(391), h: P(106), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(pinText("ember-lb-c2l", "TOP 25 VOLUME", 1147, 396, { size: P(12), weight: "semibold", color: ui.hex("#97999d") }));
                nodes.push(pinText("ember-lb-c2n", lb.volume, 1147, 420, { size: P(20), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-c2s", "Combined across top 25", 1147, 450, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-g1", pin: { left: P(678), top: P(500) }, w: P(433), h: P(200), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1 })
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-g1b", pin: { left: P(700), top: P(520) }, w: P(60), h: P(28), radius: 8, fill: ui.hex("#212327"), center: true },
                        [ui.text("#2", { size: P(13), weight: "semibold", color: ui.hex("#c6c8cc") })]
                    )
                );
                nodes.push(pinText("ember-lb-g1n", "luxusss", 700, 566, { size: P(17), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g1v", lb.second, 700, 616, { size: P(34), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g1u", "tokens", 826, 632, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(
                    ui.box({ key: "ember-lb-g2", pin: { left: P(1125), top: P(500) }, w: P(391), h: P(200), radius: 10, fill: ui.hex("#1a1608"), border: ui.hex("#3a2f10"), borderWidth: 1 })
                );
                nodes.push(
                    ui.box(
                        { key: "ember-lb-g2b", pin: { left: P(1147), top: P(520) }, w: P(60), h: P(28), radius: 8, fill: ui.hex("#3a2f10"), center: true },
                        [ui.text("#1", { size: P(13), weight: "semibold", color: ui.hex("#f0c93a") })]
                    )
                );
                nodes.push(pinText("ember-lb-g2n", "wanwinkle", 1147, 566, { size: P(17), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g2v", lb.first, 1147, 616, { size: P(34), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(pinText("ember-lb-g2u", "tokens", 1286, 632, { size: P(14), color: ui.hex("#97999d") }));
            } else if (state.page === "agents") {
                // Multi Agents switches the whole window into the AgentKit team harness.
                nodes.push(
                    ui.box({ key: "ember-ag-side", pin: { left: 0, top: 0 }, w: P(308), h: "full", fill: ui.hex("#0c0e12") })
                );
                nodes.push(pinText("ember-ag-chat", "←  Chat", 22, 28, { size: P(15), color: ui.hex("#c6c8cc") }));
                nodes.push(
                    ui.box(
                        { key: "ember-ag-newteam", pin: { left: P(12), top: P(70) }, w: P(284), h: P(40), radius: 7, fill: ui.hex("#111317"), hover: ui.hex("#191b1f"), pl: P(12), align: "center", onPress: () => {}, role: "button", label: "New team" },
                        [ui.row({ key: "ember-ag-newteam-row", gap: P(11), align: "center" }, [
                            ui.icon("ember-plus", { size: P(18), shrink: false, color: ui.hex("#dee0e4") }),
                            ui.text("New team", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                        ])]
                    )
                );
                nodes.push(
                    ui.box({ key: "ember-ag-search", pin: { left: P(20), top: P(126) }, h: P(24) }, [
                        ui.row({ key: "ember-ag-search-r", gap: P(11), align: "center" }, [
                            ui.icon("search", { size: P(16), shrink: false, color: ui.hex("#97999d") }),
                            ui.text("Cerca", { size: P(15), color: ui.hex("#97999d") }),
                        ]),
                    ])
                );
                nodes.push(pinText("ember-ag-teams", "Teams", 20, 168, { size: P(14), weight: "medium", color: ui.hex("#86888c") }));
                nodes.push(
                    ui.box({ key: "ember-ag-team", pin: { left: P(20), top: P(200) }, h: P(22) }, [
                        ui.row({ key: "ember-ag-team-r", gap: P(11), align: "center" }, [
                            ui.icon("ember-folder", { size: P(16), shrink: false, color: ui.hex("#97999d") }),
                            ui.text("Tronko", { size: P(16), weight: "semibold", color: ui.hex("#f2f4f8") }),
                            ui.icon("ember-chevron-down", { size: P(10), shrink: false, color: ui.hex("#86888b") }),
                            ui.text("2", { size: P(14), color: ui.hex("#86888c") }),
                        ]),
                    ])
                );
                const agentRow = (id, name, selected, top) =>
                    ui.box(
                        { key: "ember-ag-row-" + id, pin: { left: P(12), top: P(top) }, w: P(284), h: P(54) },
                        [
                            ui.row(
                                { key: "ember-ag-rowin-" + id, w: "full", h: "full", radius: 7, pl: P(12), gap: P(12), align: "center", fill: selected ? ui.hex("#191b1f") : ui.hex("#0c0e12"), hover: ui.hex("#191b1f"), onPress: () => {}, role: "button", label: name },
                                [
                                    ui.box({ key: "ember-ag-av-" + id, w: P(24), h: P(24), radius: 5, fill: selected ? ui.hex("#3b6b3b") : ui.hex("#3b4a5e"), center: true }, [
                                        ui.text(name.slice(0, 1), { size: P(12), weight: "semibold", color: ui.hex("#e6f2e6") }),
                                    ]),
                                    ui.col({ key: "ember-ag-meta-" + id, gap: 0 }, [
                                        ui.text(name, { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                                        ui.text("Idle", { size: P(12), color: ui.hex("#86888c") }),
                                    ]),
                                ]
                            ),
                        ]
                    );
                nodes.push(agentRow("orch", "Orchestrator", true, 228));
                nodes.push(agentRow("builder", "Builder", false, 290));
                nodes.push(pinText("ember-ag-add", "+   Add agent", 22, 352, { size: P(15), color: ui.hex("#97999d") }));
                // Main header.
                nodes.push(
                    ui.box({ key: "ember-ag-head", pin: { left: P(336), top: P(26) }, h: P(28) }, [
                        ui.row({ key: "ember-ag-head-r", gap: P(8), align: "center" }, [
                            ui.text("Tronko", { size: P(15), color: ui.hex("#97999d") }),
                            ui.text("/", { size: P(15), color: ui.hex("#6f7276") }),
                            ui.text("Orchestrator", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                            ui.text("…", { size: P(15), color: ui.hex("#86888c") }),
                        ]),
                    ])
                );
                nodes.push(pinText("ember-ag-pct", "◔ 76%", 1380, 26, { size: P(14), color: ui.hex("#c6c8cc") }));
                nodes.push(
                    ui.box({ key: "ember-ag-divider", pin: { left: P(990), top: 0 }, w: 1, h: "full", fill: ui.hex("#1d1f21") })
                );
                nodes.push(pinText("ember-ag-tasks", "Tasks", 1010, 26, { size: P(14), weight: "semibold", color: ui.hex("#f2f4f8") }));
                nodes.push(ui.box({ key: "ember-ag-tasks-u", pin: { left: P(1010), top: P(58) }, w: P(46), h: P(3), fill: ui.hex("#baf600") }));
                nodes.push(pinText("ember-ag-agents-tab", "Agents", 1090, 26, { size: P(14), color: ui.hex("#97999d") }));
                nodes.push(pinText("ember-ag-notasks", "No tasks yet.", 1010, 100, { size: P(14), color: ui.hex("#6f7276") }));
                const bullets = [
                    ["Add an agent...", " – aggiunge un altro agente/worker al team (es. oltre a Orchestrator e Builder)."],
                    ["Suggestions: ask me first", " – toggle per le azioni suggerite dagli agenti: con “ask me first” ti chiedono conferma prima di eseguirle."],
                    ["Switch to split grid", " – cambia il layout della chat in griglia affiancata (utile per seguire più agenti insieme)."],
                    ["Open this chat in its own window", " – stacca la chat corrente in una finestra separata."],
                    ["Open Settings panel", " – apre il pannello impostazioni dell'app."],
                    ["Clear all chats...", " – cancella tutte le conversazioni del team."],
                    ["Clear all workers...", " – rimuove tutti i worker del team."],
                ];
                let by = 78;
                bullets.forEach(([t, d], i) => {
                    nodes.push(
                        ui.box({ key: "ember-ag-b-" + i, pin: { left: P(352), top: P(by) }, w: P(610) }, [
                            ui.row({ key: "ember-ag-br-" + i, gap: P(8), align: "start" }, [
                                ui.text("•", { size: P(14), color: ui.hex("#97999d") }),
                                ui.box({ key: "ember-ag-bt-" + i, w: P(590) }, [
                                    ui.text(t, { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8"), wrap: true }),
                                    ui.text(d, { size: P(15), color: ui.hex("#b4b6ba"), wrap: true, lineHeight: P(22) }),
                                ]),
                            ]),
                        ])
                    );
                    by += i === 1 ? 86 : 66;
                });
                nodes.push(
                    ui.box({ key: "ember-ag-tail", pin: { left: P(352), top: P(by + 10) }, w: P(610) }, [
                        ui.text("Se invece intendevi un'altra sezione (es. le tab Tasks / Agents / Browser a destra), dimmi quale e te la spiego.", {
                            size: P(15),
                            color: ui.hex("#b4b6ba"),
                            wrap: true,
                            lineHeight: P(22),
                        }),
                    ])
                );
            } else if (state.page === "skills") {
                nodes.push(pinText("ember-sk-h", "Obliterated Skill Vault", 678, 108, { size: P(26), weight: "semibold", color: ui.hex("#f2f4f8") }));
                const skTab = state.tab.skillsTab || 0;
                const skChip = state.tab.skillChip || 0;
                nodes.push(
                    tabsRow("ember-sk-tabs", 158, ["Browse 456", "Added 0", "Custom 0"], skTab, (i) => {
                        state.tab.skillsTab = i;
                        changed.Fire();
                    })
                );
                const chips = ["All 456", "Favourites 0", "Coding 125", "UI Design 68", "Web Design 48"];
                nodes.push(
                    ui.box(
                        { key: "ember-sk-chips", pin: { left: P(690), top: P(218) }, h: P(40) },
                        [
                            ui.row({ key: "ember-sk-chips-row", gap: P(9), align: "center" }, chips.map((label, i) => {
                                const on = i === skChip;
                                return ui.box(
                                    {
                                        key: "ember-sk-chip-" + i,
                                        h: P(36),
                                        px: P(12),
                                        center: true,
                                        radius: 8,
                                        fill: on ? ui.hex("#212327") : ui.hex("#0a0c10"),
                                        border: on ? undefined : ui.hex("#2e3033"),
                                        borderWidth: 1,
                                        hover: ui.hex("#191b1f"),
                                        onPress: () => {
                                            state.tab.skillChip = i;
                                            changed.Fire();
                                        },
                                        role: "button",
                                        label,
                                    },
                                    [ui.text(label, { size: P(14), color: on ? ui.hex("#f2f4f8") : ui.hex("#97999d") })]
                                );
                            })),
                        ]
                    )
                );
                const skills = [
                    ["ember-skills", ".NET & CIL Bytecode Analysis", "Inspect assemblies, metadata tokens, async state machines, and P/Invoke"],
                    ["ember-agents", "2D Sprites & Tilemap Perf", "Texture atlases, pixel-perfect cameras, and chunked rendering"],
                    ["ember-usage", "A/B Test & Experiment Design", "Clear hypotheses, sample size math, guardrails, and no peeking"],
                    ["ember-leaderboard", "Accessible Web Forms & Validation UX", "Instant inline feedback, autofill attributes, smart defaults, and zero friction"],
                ];
                skills.forEach(([icon, title, desc], i) => {
                    const col = i % 2;
                    const row = Math.floor(i / 2);
                    const x = col === 0 ? 678 : 1100;
                    const y = 280 + row * 190;
                    nodes.push(
                        ui.box({ key: "ember-sk-card-" + i, pin: { left: P(x), top: P(y) }, w: P(404), h: P(176), radius: 10, fill: ui.hex("#111317"), border: ui.hex("#1f2125"), borderWidth: 1, px: P(18), py: P(16) }, [
                            ui.col({ key: "ember-sk-cardc-" + i, w: "full", h: "full", gap: P(10) }, [
                                ui.icon(icon, { size: P(20), shrink: false, color: ui.hex("#97999d") }),
                                ui.text(title, { size: P(16), weight: "semibold", color: ui.hex("#f2f4f8") }),
                                ui.text(desc, { size: P(14), color: ui.hex("#97999d"), wrap: true, lineHeight: P(20) }),
                                ui.row({ key: "ember-sk-cardfoot-" + i, w: "full", justify: "between", align: "center" }, [
                                    ui.text("☆", { size: P(16), color: ui.hex("#97999d") }),
                                    ui.box(
                                        { key: "ember-sk-add-" + i, h: P(32), px: P(16), center: true, radius: 8, fill: ui.hex("#212327"), hover: ui.hex("#2a2c31"), onPress: () => {}, role: "button", label: "Add " + title },
                                        [ui.text("Add", { size: P(14), weight: "semibold", color: ui.hex("#f2f4f8") })]
                                    ),
                                ]),
                            ]),
                        ])
                    );
                });
            }
            return nodes;
        }

        return ui.box({ key: "ember-overlay-root", w: "full", h: "full" }, [
            ui.box(
                {
                    key: "ember-overlay-layer",
                    pin: { left: 0, top: 0 },
                    w: "full",
                    h: "full",
                },
            [
                // Backdrop covering the native sidebar header/nav with the official surface
                // colour. It is anchored to the top and bottom edges, so it always covers the
                // whole column whatever the window height is.
                ui.box({
                    key: "ember-ov-panel",
                    pin: { left: 0, top: 0, bottom: 0 },
                    w: P(308),
                    fill: ui.hex("#0c0e12"),
                }),
                // The native build paints the OpenCode wordmark across the top of the content
                // area. Cover that band and the cut project chip, then draw the EmberCode
                // versions of both. Anchored left+right so they follow the window width.
                ui.box({
                    key: "ember-ov-wordmark-cover",
                    pin: { left: P(308), right: 0, top: P(224) },
                    h: P(120),
                    fill: ui.hex("#0a0c10"),
                }),
                ui.box(
                    {
                        key: "ember-ov-wordmark",
                        pin: { left: P(308), right: 0, top: P(224), h: P(120) },
                    },
                    [
                        ui.row({ key: "ember-ov-wordmark-row", w: "full", h: "full", justify: "center", align: "center" }, [
                            ui.text("EmberCode", { size: P(96), weight: "semibold", color: ui.hex("#26282c") }),
                        ]),
                    ]
                ),
                ui.box({
                    key: "ember-ov-chip-cover",
                    pin: { left: P(308), top: P(0) },
                    w: P(200),
                    h: P(56),
                    fill: ui.hex("#0a0c10"),
                }),
                ui.box(
                    {
                        key: "ember-ov-chip",
                        pin: { left: P(316), top: P(11) },
                        w: P(150),
                        h: P(34),
                        radius: 7,
                        px: P(12),
                        gap: P(8),
                        align: "center",
                        fill: ui.hex("#111317"),
                        hover: ui.hex("#191b1f"),
                        onPress: () => {},
                        role: "button",
                        label: "EmberCode",
                    },
                    [
                        ui.row({ key: "ember-ov-chip-row", gap: P(8), align: "center" }, [
                            ui.text("EmberCode", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                            ui.icon("ember-chevron-down", { size: P(11), shrink: false, color: ui.hex("#86888b") }),
                        ]),
                    ]
                ),
                // The native build keeps a "default project" strip under the composer. The
                // official build has no such row, so paint it out.
                ui.box({
                    key: "ember-ov-defproj-cover",
                    pin: { left: P(308), right: 0, top: P(462) },
                    h: P(50),
                    fill: ui.hex("#0a0c10"),
                }),
                // Header controls.
                ui.box(
                    {
                        key: "ember-ov-menu",
                        pin: { left: P(12), top: P(21) },
                        onPress: () => {},
                        role: "button",
                        label: "App menu",
                    },
                    [iconButton("App menu", "menu", () => {}, 26)]
                ),
                ui.box(
                    {
                        key: "ember-ov-toggle",
                        pin: { left: P(258), top: P(21) },
                        onPress: RUN("sidebar"),
                        role: "button",
                        label: "Sidebar",
                    },
                    [iconButton("Sidebar", "sidebar", RUN("sidebar"), 26)]
                ),
                // New session pill.
                ui.box(
                    {
                        key: "ember-ov-new-wrap",
                        pin: { left: P(14), top: P(73) },
                        w: P(282),
                        h: P(40),
                    },
                    [
                        ui.row(
                            {
                                key: "ember-ov-new",
                                w: "full",
                                h: "full",
                                radius: 7,
                                pl: P(9),
                                gap: P(11.5),
                                align: "center",
                                fill: ui.hex("#111317"),
                                hover: ui.hex("#191b1f"),
                                onPress: RUN("session.new"),
                                role: "button",
                                label: "Nuova sessione",
                            },
                            [
                                ui.icon("ember-plus", { size: P(20), shrink: false, color: ui.hex("#dee0e4") }),
                                ui.text("Nuova sessione", { size: P(15), weight: "semibold", color: ui.hex("#f2f4f8") }),
                            ]
                        ),
                    ]
                ),
                // Destination rows.
                ...nav.map(([id, label, icon, onPress, topPx]) =>
                    sidebarNavRow(
                        id,
                        label,
                        icon,
                        onPress,
                        state.page === id || (id === "home" && !state.page && routeKind === "home"),
                        topPx
                    )
                ),
                // Projects header and add button.
                ui.box(
                    {
                        key: "ember-ov-projects",
                        pin: { left: P(25), top: P(341) },
                        h: P(18),
                    },
                    [ui.text("Projects", { size: P(14), weight: "medium", color: ui.hex("#86888c") })]
                ),
                ui.box(
                    {
                        key: "ember-ov-add-project",
                        pin: { left: P(266), top: P(337) },
                        w: P(24),
                        h: P(24),
                        center: true,
                        radius: 5,
                        hover: ui.hex("#191b1f"),
                        role: "button",
                        label: "Add project",
                        onPress: () => {},
                    },
                    [ui.icon("ember-plus", { size: P(20), color: ui.hex("#919397") })]
                ),
                ...projectNodes(),
                // Official Home headings are small muted labels. Cover the native
                // localised headings and repaint them with the fork's wording/style.
                ...(routeKind === "home" && !state.page
                    ? [
                          ui.box({ key: "ember-ov-progetti-cover", pin: { left: P(345), top: P(152) }, w: P(74), h: P(26), fill: ui.hex("#0a0c10") }),
                          ui.box({ key: "ember-ov-ieri-cover", pin: { left: P(712), top: P(152) }, w: P(136), h: P(26), fill: ui.hex("#0a0c10") }),
                          ui.box(
                              { key: "ember-ov-progetti-label", pin: { left: P(347), top: P(155) } },
                              [ui.text("Progetti", { size: P(15), weight: "medium", color: ui.hex("#97999d") })]
                          ),
                          ui.box(
                              { key: "ember-ov-ieri-label", pin: { left: P(715), top: P(155) } },
                              [ui.text("Ieri", { size: P(15), weight: "medium", color: ui.hex("#97999d") })]
                          ),
                      ]
                    : []),
                // The official "oobliterated" settings page has no heading and shows four
                // centred lines. The About page uses the same build info layout.
                ...(routeKind === "settings" && (settingsPage.endsWith("oobliterated") || settingsPage.endsWith("about"))
                    ? [
                          ui.box({
                              key: "ember-ov-oo-cover",
                              pin: { left: P(630), top: 0, right: 0 },
                              h: P(520),
                              fill: ui.hex("#0a0c10"),
                          }),
                          ...[
                              [117, "Versione 2027.2.21.51"],
                              [160, "ojailbreaks.com"],
                              [202, "Built on OpenCode · © Anomaly Innovations, Inc. · MIT License"],
                              [245, "Note di terze parti"],
                          ].map(([y, line], i) =>
                              ui.box(
                                  {
                                      key: "ember-ov-oo-line-" + i,
                                      pin: { right: 0, top: P(y) },
                                      w: P(493),
                                      h: P(20),
                                      justify: "center",
                                  },
                                  [ui.text(line, { size: P(15), color: ui.hex("#97999d") })]
                              )
                          ),
                      ]
                    : []),
                ...destinationNodes(),
            ]
            ),
        ]);
    }

    ctx.AddSlot({
        id: "official-sidebar",
        at: "window.overlay",
        render: (v, props) => {
            let r = {};
            try {
                if (App && typeof App.Route === "function") r = App.Route() || {};
            } catch (_) {}
            const ver = [r.kind || "", r.settingsPage || "", r.sessionId || "", r.directory || "", state.page, changed.Version()].join("|");
            return v.Memo("ember-sidebar-overlay-memo", ver, () => renderSidebarOverlay());
        },
    });

    // Keep the built-in project list at the official y-offset (below our painted header).
    ctx.AddSlot({
        id: "official-sidebar-spacer",
        at: "sidebar.section",
        // The native session list is drawn above the overlay layer, so covering it is not
        // enough: the spacer pushes it past the bottom of the window and the painted list
        // in the overlay is the only one the user sees.
        render: () => ui.box({ key: "ember-sidebar-spacer", w: "full", h: 660 }),
    });

    ctx.AddSlot({
        id: "official-sidebar-footer",
        at: "sidebar.footer",
        render: () => {
            let System = null;
            try {
                System = ctx.GetService("System");
            } catch (_) {}
            const openExternal = (url) => () => {
                try {
                    if (System && typeof System.OpenExternal === "function") System.OpenExternal(url);
                } catch (_) {}
            };
            const footerRow = (id, label, icon, onPress, opts) => {
                const o = opts || {};
                const kids = [
                    ui.icon(icon, { size: P(20), shrink: false, color: ui.hex(o.iconColor || "#97999d") }),
                    ui.text(label, { size: P(15), weight: "medium", color: ui.hex("#97999d") }),
                ];
                if (o.chevron) {
                    kids.push(ui.icon("ember-chevron-right", { size: P(13), shrink: false, color: ui.hex("#86888c") }));
                }
                if (o.count != null) {
                    kids.push(ui.box({ key: "ember-footer-grow-" + id, grow: 1, h: P(1) }));
                    kids.push(ui.text(String(o.count), { size: P(13), color: ui.hex("#86888c") }));
                }
                return ui.row(
                    {
                        key: "ember-footer-" + id,
                        w: "full",
                        h: "full",
                        radius: P(8),
                        pl: P(10),
                        pr: P(11),
                        gap: P(11),
                        align: "center",
                        hover: ui.hex("#191b1f"),
                        onPress,
                        role: "button",
                        label,
                    },
                    kids
                );
            };
            const footerPin = (key, top, child, h) =>
                ui.box(
                    {
                        key: "ember-footer-" + key + "-pin",
                        pin: { left: P(0.01), top: P(top) },
                        w: P(282.5),
                        h: P(h == null ? 36 : h),
                    },
                    [child]
                );
            // Official footer geometry (physical px, root bottom anchored to native sidebar bottom).
            // Root height 200: local top = VM y - 617.5.
            return ui.box({ key: "ember-sidebar-footer", w: "full", h: P(200) }, [
                footerPin("history", 5, footerRow("history", "Previous chats", "ember-history", OPEN_PAGE("history"), { chevron: true, count: 7 })),
                ui.box({
                    key: "ember-footer-hr-1",
                    pin: { left: P(-0.75), top: P(48.5) },
                    w: P(283.5),
                    h: P(2),
                    fill: ui.hex("#1f2125"),
                }),
                footerPin("discord", 57, footerRow("discord", "Discord", "ember-discord", openExternal("https://discord.gg/ojailbreaks"))),
                footerPin("oj", 93, footerRow("ojailbreaks", "ojailbreaks", "ember-ojailbreaks", openExternal("https://ojailbreaks.com"))),
                ui.box({
                    key: "ember-footer-hr-2",
                    pin: { left: P(-0.75), top: P(136.5) },
                    w: P(283.5),
                    h: P(1),
                    fill: ui.hex("#1f2125"),
                }),
                ui.box(
                    {
                        key: "ember-footer-avatar",
                        pin: { left: P(6), top: P(156.5) },
                        w: P(32),
                        h: P(32),
                        radius: P(6),
                        hover: ui.hex("#191b1f"),
                        role: "button",
                        label: "Accounts",
                        onPress: openAccountsMenu,
                    },
                    [ui.icon("ember-avatar", { size: P(32), shrink: false, color: ui.hex("#baf600") })]
                ),
                ui.box(
                    {
                        key: "ember-accounts-trigger",
                        pin: { left: P(47.25), top: P(155) },
                        radius: P(6),
                        hover: ui.hex("#191b1f"),
                        role: "button",
                        label: "Accounts",
                        onPress: openAccountsMenu,
                    },
                    [
                        ui.col({ key: "ember-footer-accounts-col", gap: P(0) }, [
                            ui.text("Accounts", { size: P(15), weight: "medium", color: ui.hex("#f2f4f8") }),
                            ui.text(activeProviderCount() + " active", { size: P(13), color: ui.hex("#97999d") }),
                        ]),
                    ]
                ),
                ui.box(
                    {
                        key: "ember-footer-accounts-chevron",
                        pin: { left: P(219.5), top: P(168.5) },
                        w: P(11),
                        h: P(11),
                        radius: P(3),
                        hover: ui.hex("#191b1f"),
                        role: "button",
                        label: "Accounts menu",
                        onPress: openAccountsMenu,
                    },
                    [ui.icon("ember-chevron-down", { size: P(11), shrink: false, color: ui.hex("#8d8f93") })]
                ),
                ui.box(
                    {
                        key: "ember-footer-gear",
                        pin: { left: P(253), top: P(161) },
                        w: P(22),
                        h: P(22),
                        center: true,
                        radius: P(5),
                        hover: ui.hex("#191b1f"),
                        role: "button",
                        label: "Settings",
                        onPress: () => {
                            try {
                                if (Layout && typeof Layout.OpenSettings === "function") Layout.OpenSettings("embercode");
                            } catch (_) {}
                        },
                    },
                    [ui.icon("ember-gear", { size: P(20), shrink: false, color: ui.hex("#f2f4f8") })]
                ),
            ]);
        },
    });

    function renderDestinationPage(title, subtitle, body) {
        return (v) =>
            ui.col({ key: "ember-dest-" + title, w: "full", gap: 14, py: 8 }, [
                ui.text(title, { size: 20, weight: "semibold", color: ui.hex("#f2f4f8") }),
                ui.text(subtitle || "", { size: 13, color: ui.hex("#9aa0a6"), wrap: true }),
                ui.box({ w: "full", h: 1, fill: ui.hex("#1d1f21") }),
                ui.text(body || "", { size: 13, lineHeight: 20, color: ui.hex("#b4b6ba"), wrap: true }),
            ]);
    }

    ctx.AddSettingsPage({
        id: "oobliterated",
        icon: "shield",
        title: "oobliterated",
        description: "Informazioni sulla build e note di terze parti.",
        entries: [],
        render: () => null,
    });

    ctx.AddSettingsPage({
        id: "embercode",
        icon: "shield",
        title: "EmberCode",
        description: "Provider sign-in, account stacks, prompt rewriter, ad tokens and wire egress.",
        entries: [
            { id: "embercode-freepi", title: "FreePi account", description: "Sign in with the browser or connect an API key, stack accounts and rotate.", keywords: "freepi login token api key account" },
            { id: "embercode-freecode", title: "FreeCode account", description: "Device-code sign-in for freecode.sh with stacked accounts.", keywords: "freecode freecode.sh login device code account" },
            { id: "embercode-freebuff", title: "Freebuff account", description: "Browser sign-in for Freebuff with stacked accounts and quotas.", keywords: "freebuff login account quota" },
            { id: "embercode-qoder", title: "Qoder account", description: "Sign in with Qoder, check credits and switch accounts.", keywords: "qoder login account credits" },
            { id: "embercode-autojb", title: "Auto JB instructions", description: "Edit Auto JB prompt, presets and Always adopt.", keywords: "auto jb abliterated prompt presets" },
            { id: "embercode-shield", title: "Network Shield & WARP Proxy", description: "Egress modes, proxies, WARP, Tor and exit IP rotation.", keywords: "shield network warp proxy tor egress rotate ip" },
            { id: "embercode-reset", title: "Reset Counters", description: "Reset local usage counters and rotate exit IP.", keywords: "reset counters cooldown usage" },
            { id: "embercode-chats", title: "Import or export chats", description: "Export everything or import a JSON / SQLite chat backup.", keywords: "chats import export backup chat" },
        ],
        render: (v) => renderPage(v),
    });

    ctx.AddComposerPill({
        id: "embercode",
        order: 60,
        show(props) {
            if (!props.sessionId) return null;
            const s = state.status;
            return {
                label: s ? `EmberCode · ${s.autoJb ? "Auto JB" : "JB off"} · ${s.rotations} rot` : "EmberCode",
                icon: "shield",
                tone: s && s.autoJb ? "accent" : "warning",
            };
        },
        renderMenu(view) {
            const s = state.status;
            return view.Memo("embercode-menu", `${changed.Version()}:${state.rotating ? 1 : 0}`, () =>
                ui.col({ key: "embercode-menu-panel", w: "full", gap: 10 }, [
                    ui.text(
                        s
                            ? `Bridges: FreePi ${s.freepiConnected ? "on" : "off"} · FreeCode ${s.freecodeConnected ? "on" : "off"} · Freebuff ${s.freebuffConnected ? "on" : "off"}`
                            : loadingText(),
                        MUTED
                    ),
                    ui.text(s ? `Auto JB: ${s.autoJb ? "active" : "disabled"} · Rotations: ${s.rotations}` : "", MUTED),
                    ui.row({ gap: 8, align: "center" }, [
                        ui.button({
                            key: "embercode-menu-rotate",
                            text: state.rotating ? "Rotating..." : "Rotate identity",
                            variant: "neutral",
                            size: "small",
                            disabled: state.rotating || !s,
                            onPress: () => {
                                if (Popover) Popover.Close();
                                rotateAsync();
                            },
                        }),
                        ui.button({
                            key: "embercode-menu-settings",
                            text: "Settings",
                            variant: "ghost",
                            size: "small",
                            onPress: () => {
                                if (Popover) Popover.Close();
                                Layout.OpenSettings("embercode");
                            },
                        }),
                    ]),
                ])
            );
        },
    });
});
