// Fastpay application logic (UI preserved, functionality only)

let currentScreenshot = null;
let paymentTimerInterval = null;

function getPagePath(pageName) {
    return window.location.pathname.includes("/pages/") ? pageName : ("pages/" + pageName);
}

function navigateToPage(pageName) {
    window.location.href = getPagePath(pageName);
}

function getCurrentUserId() {
    const stored = localStorage.getItem("userId");
    if (stored) return stored;
    const currentUserRaw = localStorage.getItem("currentUser");
    if (!currentUserRaw) return null;
    try {
        const currentUser = JSON.parse(currentUserRaw);
        const userId = currentUser && currentUser.id ? String(currentUser.id) : null;
        if (userId) {
            localStorage.setItem("userId", userId);
            return userId;
        }
    } catch (error) {
        // Ignore bad localStorage payload and continue as logged out.
    }
    return null;
}

function escapeHtml(value) {
    return String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function currency(value) {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n : 0;
}

async function initApp() {
    try {
        if (typeof initSupabase === "function") {
            await initSupabase();
        }
    } catch (error) {
        console.error("Failed to initialize app:", error);
    }

    try { await ensureUserIdentity(); } catch (error) {}

    setupBuyButtons();
    setupFilterTabs();
    setupCurrencyTabs();
    setupCopyButtons();
    setupLogoutButton();
    setupQRCodePreview();
}

async function getCurrentUserRecord() {
    if (window.__fastpayUser && window.__fastpayUser.id) return window.__fastpayUser;
    const userId = getCurrentUserId();
    if (!userId || !window.db || typeof window.db.getUser !== "function") return null;
    const { data, error } = await window.db.getUser(userId);
    if (error || !data) return null;
    window.__fastpayUser = data;
    return data;
}

async function ensureUserIdentity() {
    const user = await getCurrentUserRecord();
    if (!user) return;

    // Keep legacy IDs working if pages already use them.
    const nameEl = document.getElementById("userName");
    const emailEl = document.getElementById("userEmail");
    if (nameEl) nameEl.textContent = user.name || user.email || "User";
    if (emailEl) emailEl.textContent = user.email || "-";

    // Fill any declarative bindings.
    document.querySelectorAll("[data-user-name]").forEach((el) => {
        el.textContent = user.name || user.email || "User";
    });
    document.querySelectorAll("[data-user-email]").forEach((el) => {
        el.textContent = user.email || "-";
    });
    document.querySelectorAll("[data-user-name-email]").forEach((el) => {
        const nm = user.name || user.email || "User";
        const em = user.email || "-";
        el.textContent = nm + " (" + em + ")";
    });
}

async function loadWalletBalance() {
    const userId = getCurrentUserId();
    if (!userId || !window.db || typeof window.db.getWalletBalance !== "function") return { data: null, error: null };
    try {
        let { data, error } = await window.db.getWalletBalance(userId);
        if ((error || !data) && typeof window.db.getUser === "function") {
            const user = await window.db.getUser(userId);
            if (!user.error && user.data) {
                data = { balance: currency(user.data.wallet_balance) };
                error = null;
            }
        }
        if (!error) {
            const balance = currency(data && data.balance);
            const all = document.querySelectorAll("#walletBalance, [data-wallet-balance]");
            all.forEach((el) => {
                el.textContent = "Rs" + balance.toLocaleString();
            });
        }
        return { data, error };
    } catch (error) {
        return { data: null, error: error.message || "Failed to load wallet balance" };
    }
}

async function createOrder(orderPayload) {
    if (!window.db || typeof window.db.createOrder !== "function") {
        return { data: null, error: "Database client not ready" };
    }
    try {
        const payload = {
            user_id: orderPayload.user_id,
            order_item_id: orderPayload.order_item_id || null,
            amount: currency(orderPayload.amount),
            reward: currency(orderPayload.reward || 0),
            quota: currency(orderPayload.quota || 0),
            currency: orderPayload.currency || "INR",
            type: orderPayload.type || "buy",
            status: "pending"
        };
        return await window.db.createOrder(payload);
    } catch (error) {
        return { data: null, error: error.message || "Failed to create order" };
    }
}

async function payOrder(orderId, paymentPayload) {
    // Payment proof submission for verification.
    if (!window.db || typeof window.db.submitPaymentProof !== "function") {
        return { data: null, error: "Database client not ready" };
    }
    try {
        const result = await window.db.submitPaymentProof(orderId, {
            payment_method: paymentPayload.payment_method || "UPI",
            utr_number: (paymentPayload.utr_number || "").trim(),
            screenshot_url: paymentPayload.screenshot_url || null
        });
        return result;
    } catch (error) {
        return { data: null, error: error.message || "Failed to pay order" };
    }
}

async function cancelOrder(orderId) {
    if (!window.db || typeof window.db.cancelOrder !== "function") {
        return { data: null, error: "Database client not ready" };
    }
    try {
        return await window.db.cancelOrder(orderId);
    } catch (error) {
        return { data: null, error: error.message || "Failed to cancel order" };
    }
}

async function updateOrderStatus(orderId, status) {
    if (!window.db || typeof window.db.updateOrderStatus !== "function") {
        return { data: null, error: "Database client not ready" };
    }
    try {
        const result = await window.db.updateOrderStatus(orderId, status);
        if (!result.error && status === "paid") {
            await loadWalletBalance();
        }
        return result;
    } catch (error) {
        return { data: null, error: error.message || "Failed to update order status" };
    }
}

async function checkPendingOrders() {
    const userId = getCurrentUserId();
    if (!userId || !window.db || typeof window.db.checkPendingOrders !== "function") {
        return { data: null, error: null };
    }
    try {
        return await window.db.checkPendingOrders(userId);
    } catch (error) {
        return { data: null, error: error.message || "Failed to check pending orders" };
    }
}

async function loadTransactionHistory() {
    const userId = getCurrentUserId();
    if (!userId || !window.db || typeof window.db.fetchTransactions !== "function") {
        return { data: [], error: null };
    }
    try {
        return await window.db.fetchTransactions(userId);
    } catch (error) {
        return { data: [], error: error.message || "Failed to load transactions" };
    }
}

function setupBuyButtons() {
    const buyButtons = document.querySelectorAll(".buy-btn[data-amount]");
    buyButtons.forEach((btn) => {
        btn.addEventListener("click", function () {
            const amount = this.getAttribute("data-amount");
            const reward = this.getAttribute("data-reward");
            const quota = this.getAttribute("data-quota");
            buyProduct(amount, reward, quota);
        });
    });
}

function buyProduct(amount, reward, quota) {
    const params = new URLSearchParams({
        amount: amount || "0",
        reward: reward || "0",
        quota: quota || "0",
        paymentKey: Date.now().toString(),
        start: "1"
    });
    navigateToPage("payment-voucher.html?" + params.toString());
}

function setupFilterTabs() {
    const filterBtns = document.querySelectorAll(".filter span");
    if (filterBtns.length === 0) return;
    filterBtns.forEach((btn) => {
        btn.addEventListener("click", function () {
            filterBtns.forEach((b) => b.classList.remove("active"));
            this.classList.add("active");
        });
    });
}

function setupCurrencyTabs() {
    const tabBtns = document.querySelectorAll(".tab");
    if (tabBtns.length === 0) return;
    tabBtns.forEach((btn) => {
        btn.addEventListener("click", function () {
            tabBtns.forEach((b) => b.classList.remove("active"));
            this.classList.add("active");
        });
    });
}

function startPaymentTimer() {
    const timerElement = document.querySelector(".timer");
    if (!timerElement) return;
    let timeRemaining = 20 * 60;

    const urlParams = new URLSearchParams(window.location.search);
    const paymentKey = urlParams.get("paymentKey") || urlParams.get("order_id") || "";
    const shouldStart = urlParams.get("start") === "1";
    const storageKey = paymentKey ? ("paymentStartTime_" + paymentKey) : "paymentStartTime";

    const started = localStorage.getItem(storageKey);
    if (started) {
        const elapsed = Math.floor((Date.now() - parseInt(started, 10)) / 1000);
        timeRemaining = Math.max(0, timeRemaining - elapsed);
    } else if (shouldStart) {
        localStorage.setItem(storageKey, Date.now().toString());
    }

    if (paymentTimerInterval) clearInterval(paymentTimerInterval);
    paymentTimerInterval = setInterval(() => {
        if (timeRemaining <= 0) {
            clearInterval(paymentTimerInterval);
            timerElement.textContent = "00:00:00";
            timerElement.style.color = "#ff5252";
            localStorage.removeItem(storageKey);
            navigateToPage("order.html");
            return;
        }
        const mm = Math.floor(timeRemaining / 60);
        const ss = timeRemaining % 60;
        timerElement.textContent = "00:" + String(mm).padStart(2, "0") + ":" + String(ss).padStart(2, "0");
        if (timeRemaining < 300) timerElement.style.color = "#ff5252";
        timeRemaining -= 1;
    }, 1000);
}

function setupCopyButtons() {
    document.querySelectorAll(".copy-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
            const sibling = btn.parentElement && btn.parentElement.querySelector("span:last-child");
            if (sibling && sibling.textContent) {
                navigator.clipboard.writeText(sibling.textContent).then(() => alert("Copied to clipboard!"));
            }
        });
    });
}

function copyToClipboard(elementId) {
    const el = document.getElementById(elementId);
    if (!el) return;
    navigator.clipboard.writeText(el.textContent || "").then(() => alert("Copied to clipboard!"));
}

function setupLogoutButton() {
    const logoutBtn = document.querySelector(".logout-btn");
    if (!logoutBtn) return;
    logoutBtn.addEventListener("click", () => {
        if (confirm("Are you sure you want to logout?")) {
            sessionStorage.clear();
            localStorage.removeItem("currentUser");
            localStorage.removeItem("userId");
            navigateToPage("login.html");
        }
    });
}

function setupQRCodePreview() {
    const qrInput = document.getElementById("qr-image");
    if (!qrInput) return;
    qrInput.addEventListener("change", (e) => {
        const file = e.target.files && e.target.files[0];
        const preview = document.getElementById("qr-preview");
        const previewImg = document.getElementById("qr-img-preview");
        if (!file || !preview || !previewImg) return;
        const reader = new FileReader();
        reader.onload = (evt) => {
            previewImg.src = evt.target.result;
            preview.style.display = "block";
        };
        reader.readAsDataURL(file);
    });
}

function previewScreenshot(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
        currentScreenshot = e.target.result;
        const img = document.getElementById("screenshot-img");
        const preview = document.getElementById("screenshot-preview");
        const box = document.querySelector(".upload-box");
        if (img) img.src = currentScreenshot;
        if (preview) preview.style.display = "block";
        if (box) box.style.display = "none";
    };
    reader.readAsDataURL(file);
}

function removeScreenshot() {
    currentScreenshot = null;
    const input = document.getElementById("screenshot-input");
    const img = document.getElementById("screenshot-img");
    const preview = document.getElementById("screenshot-preview");
    const box = document.querySelector(".upload-box");
    if (input) input.value = "";
    if (img) img.src = "";
    if (preview) preview.style.display = "none";
    if (box) box.style.display = "block";
}

async function loadUserProfile() {
    const userId = getCurrentUserId();
    if (!userId || !window.db || typeof window.db.getUser !== "function") return;
    const { data } = await window.db.getUser(userId);
    if (!data) return;
    const nameEl = document.getElementById("userName");
    const emailEl = document.getElementById("userEmail");
    const phoneEl = document.getElementById("userPhone");
    const phone2El = document.getElementById("userPhone2");
    if (nameEl) nameEl.textContent = data.name || data.email || "User";
    if (emailEl) emailEl.textContent = data.email || "-";
    if (phoneEl) phoneEl.textContent = data.phone || "-";
    if (phone2El) phone2El.textContent = data.phone || "-";
}

async function loadTeamFromSupabase() {
    const userId = getCurrentUserId();
    if (!userId || !window.db || typeof window.db.getTeamMembers !== "function") return;
    const { data } = await window.db.getTeamMembers(userId);
    const total = Array.isArray(data) ? data.length : 0;
    const direct = Math.floor(total * 0.6);
    const indirect = total - direct;
    const totalEl = document.getElementById("totalMembers");
    const directEl = document.getElementById("directMembers");
    const indirectEl = document.getElementById("indirectMembers");
    if (totalEl) totalEl.textContent = String(total);
    if (directEl) directEl.textContent = String(direct);
    if (indirectEl) indirectEl.textContent = String(indirect);
}

async function submitTaskCompletion(taskName, reward) {
    const userId = getCurrentUserId();
    if (!userId || !window.db || typeof window.db.completeTask !== "function") return false;
    const done = await window.db.completeTask({
        user_id: userId,
        task_name: taskName,
        reward: currency(reward),
        completion_date: new Date().toISOString().slice(0, 10),
        completed_at: new Date().toISOString()
    });
    if (done.error) return false;
    await loadWalletBalance();
    return true;
}

async function loadWalletFromSupabase() {
    return loadWalletBalance();
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initApp);
} else {
    initApp();
}
