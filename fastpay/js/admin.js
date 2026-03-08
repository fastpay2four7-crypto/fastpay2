// Fastpay admin payment controls.
// This file adds admin-facing helpers without changing existing UI.

async function approvePayment(orderId) {
    if (!orderId) return { data: null, error: "orderId is required" };
    if (!window.db || typeof window.db.updateOrderStatus !== "function") {
        return { data: null, error: "Database client not ready" };
    }
    return window.db.updateOrderStatus(orderId, "paid");
}

async function rejectPayment(orderId) {
    if (!orderId) return { data: null, error: "orderId is required" };
    if (!window.db || typeof window.db.updateOrderStatus !== "function") {
        return { data: null, error: "Database client not ready" };
    }
    return window.db.updateOrderStatus(orderId, "cancelled");
}

window.approvePayment = approvePayment;
window.rejectPayment = rejectPayment;
