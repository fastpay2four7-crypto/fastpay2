// Fastpay Supabase data layer (production flow, no fake data)

const SUPABASE_URL = "https://ynbaptjzcqvmrewqgqqn.supabase.co";
const SUPABASE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InluYmFwdGp6Y3F2bXJld3FncXFuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI2NTM2NzUsImV4cCI6MjA4ODIyOTY3NX0.LntjHVoaHssZmz_2F_Tpak6Vj4nREh_P5Xh9ITfiBCY";

const ORDER_STATUS = {
    PENDING: "pending",
    PENDING_VERIFICATION: "pending_verification",
    PAID: "paid",
    CANCELLED: "cancelled"
};
const TABLES = {
    wallet: ["wallet", "wallets"],
    transactions: ["transactions", "wallet_transactions"],
    tasks: ["daily_tasks", "tasks"]
};

let supabaseClient = null;
const tableCache = {};

function n(value) {
    const x = Number(value);
    return Number.isFinite(x) ? x : 0;
}

function pErr(error) {
    if (!error) return null;
    if (typeof error === "string") return error;
    return error.message || JSON.stringify(error);
}

function missingTable(error) {
    if (!error) return false;
    if (typeof error === "string") {
        return /relation .* does not exist/i.test(error);
    }
    const c = String(error.code || "");
    const m = String(error.message || "");
    return c === "42P01" || /relation .* does not exist/i.test(m);
}

function walletRow(userId, balance, source) {
    return {
        id: null,
        user_id: userId,
        balance: n(balance),
        source: source || "wallets"
    };
}

function isConflict(error) {
    if (!error) return false;
    const code = String(error.code || "");
    const msg = String(error.message || error);
    return code === "23505" || /duplicate key|already exists/i.test(msg);
}

function randomReferralCode(prefix, length) {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // avoid confusing 0/O/1/I
    const target = Math.max(4, Number(length) || 8);
    let out = "";
    try {
        if (window.crypto && window.crypto.getRandomValues) {
            const buf = new Uint8Array(target);
            window.crypto.getRandomValues(buf);
            for (let i = 0; i < target; i += 1) out += chars[buf[i] % chars.length];
        } else {
            for (let i = 0; i < target; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
        }
    } catch (e) {
        for (let i = 0; i < target; i += 1) out += chars[Math.floor(Math.random() * chars.length)];
    }
    return String(prefix || "FP") + out;
}

async function waitForSupabase() {
    if (window.supabase && window.supabase.createClient) return true;
    return new Promise((resolve) => {
        let tries = 0;
        const timer = setInterval(() => {
            tries += 1;
            if (window.supabase && window.supabase.createClient) {
                clearInterval(timer);
                resolve(true);
                return;
            }
            if (tries >= 80) {
                clearInterval(timer);
                resolve(false);
            }
        }, 100);
    });
}

async function withTable(candidates, cacheKey, runner) {
    if (!supabaseClient) return { data: null, error: "Database not connected" };
    if (cacheKey && tableCache[cacheKey]) {
        const out = await runner(tableCache[cacheKey]);
        return out;
    }
    let last = null;
    for (let i = 0; i < candidates.length; i += 1) {
        const t = candidates[i];
        const out = await runner(t);
        if (out.error && missingTable(out.error)) {
            last = out.error;
            continue;
        }
        if (cacheKey) tableCache[cacheKey] = t;
        return out;
    }
    return { data: null, error: pErr(last) || "No compatible table found" };
}

async function connectSupabase() {
    const ok = await waitForSupabase();
    if (!ok) return { client: null, error: "Supabase library failed to load" };
    if (!supabaseClient) {
        supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
            global: { headers: { Accept: "application/json" } }
        });
    }
    window.db = db;
    return { client: supabaseClient, error: null };
}

async function initSupabase() {
    const { error } = await connectSupabase();
    return !error;
}

const db = {
    // users
    async getUserByEmail(email) {
        const { data, error } = await supabaseClient.from("users").select("*").eq("email", email).limit(1).maybeSingle();
        return { data: data || null, error: pErr(error) };
    },
    async getUserByPhone(phone) {
        const { data, error } = await supabaseClient.from("users").select("*").eq("phone", phone).limit(1).maybeSingle();
        return { data: data || null, error: pErr(error) };
    },
    async getUserByReferralCode(referralCode) {
        const { data, error } = await supabaseClient.from("users").select("*").eq("referral_code", referralCode).limit(1).maybeSingle();
        return { data: data || null, error: pErr(error) };
    },
    async getUserById(id) {
        const { data, error } = await supabaseClient.from("users").select("*").eq("id", id).limit(1).maybeSingle();
        return { data: data || null, error: pErr(error) };
    },
    async getUser(userId) {
        return this.getUserById(userId);
    },
    async createUser(user) {
        let code = user.referral_code ? String(user.referral_code).trim().toUpperCase() : "";
        if (!code) {
            const gen = await this.generateUniqueReferralCode();
            if (gen.error) return { data: null, error: gen.error };
            code = String(gen.data || "").trim().toUpperCase();
        }

        const payload = {
            name: user.name,
            email: user.email,
            phone: user.phone || null,
            password: user.password,
            referral_code: code,
            referred_by: user.referred_by ? String(user.referred_by).trim().toUpperCase() : null,
            wallet_balance: n(user.wallet_balance || 0)
        };
        const { data, error } = await supabaseClient.from("users").insert([payload]).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async generateUniqueReferralCode() {
        // Uses real Supabase checks; no local/demo fallback.
        for (let i = 0; i < 12; i += 1) {
            const code = randomReferralCode("FP", 8);
            const exists = await this.getUserByReferralCode(code);
            if (exists.error) return { data: null, error: exists.error };
            if (!exists.data) return { data: code, error: null };
        }
        return { data: null, error: "Unable to generate unique referral code" };
    },

    // wallet
    async createWallet(wallet) {
        const created = await withTable(TABLES.wallet, "wallet", async (t) => {
            const { data, error } = await supabaseClient.from(t).insert([{ user_id: wallet.user_id, balance: n(wallet.balance || 0) }]).select().single();
            return { data: data || null, error: pErr(error) };
        });
        if (!created.error) return created;

        // Fallback: keep wallet balance on users table when wallets table is unavailable.
        const next = n(wallet.balance || 0);
        const { data, error } = await supabaseClient
            .from("users")
            .update({ wallet_balance: next })
            .eq("id", wallet.user_id)
            .select("id,wallet_balance")
            .maybeSingle();
        if (error) return { data: null, error: pErr(error) || created.error };
        return { data: walletRow(wallet.user_id, data && data.wallet_balance, "users"), error: null };
    },
    async getWalletByUserId(userId) {
        const walletData = await withTable(TABLES.wallet, "wallet", async (t) => {
            const { data, error } = await supabaseClient.from(t).select("*").eq("user_id", userId).limit(1).maybeSingle();
            return { data: data || null, error: pErr(error) };
        });
        if (walletData.data) return walletData;

        // Fallback to users.wallet_balance for older or simplified schemas.
        const { data: user, error: userError } = await supabaseClient
            .from("users")
            .select("id,wallet_balance")
            .eq("id", userId)
            .limit(1)
            .maybeSingle();
        if (userError) return { data: null, error: pErr(userError) || walletData.error };
        if (user) return { data: walletRow(userId, user.wallet_balance, "users"), error: null };
        return { data: null, error: walletData.error || null };
    },
    async getWalletBalance(userId) {
        return this.getWalletByUserId(userId);
    },
    async ensureWallet(userId) {
        const found = await this.getWalletByUserId(userId);
        if (found.data) return found;
        return this.createWallet({ user_id: userId, balance: 0 });
    },
    async updateWalletBalance(userId, balance) {
        const next = n(balance);
        const ensured = await this.ensureWallet(userId);
        if (ensured.error) return { data: null, error: ensured.error };

        const updated = await withTable(TABLES.wallet, "wallet", async (t) => {
            const { data, error } = await supabaseClient.from(t).update({ balance: n(balance) }).eq("user_id", userId).select().single();
            return { data: data || null, error: pErr(error) };
        });
        if (!updated.error) return updated;

        // Fallback: keep users.wallet_balance in sync when wallets table is unavailable.
        const { data, error } = await supabaseClient
            .from("users")
            .update({ wallet_balance: next })
            .eq("id", userId)
            .select("id,wallet_balance")
            .maybeSingle();
        if (error) return { data: null, error: pErr(error) || updated.error };
        return { data: walletRow(userId, data && data.wallet_balance, "users"), error: null };
    },
    async updateWallet(userId, balance) {
        return this.updateWalletBalance(userId, balance);
    },
    async walletDelta(userId, delta) {
        const w = await this.getWalletByUserId(userId);
        if (w.error) return { data: null, error: w.error };
        const current = n(w.data && w.data.balance);
        return this.updateWalletBalance(userId, current + n(delta));
    },

    // catalog / upi / banners
    async getOrderItems(type) {
        const { data, error } = await supabaseClient.from("order_items").select("*").eq("type", type || "buy").eq("status", "active").order("amount", { ascending: true });
        return { data: data || [], error: pErr(error) };
    },
    async getUPIDetails() {
        const { data, error } = await supabaseClient.from("upi_details").select("upi_id, qr_code_url").eq("is_active", true).order("created_at", { ascending: false }).limit(1).maybeSingle();
        return { data: data || null, error: pErr(error) };
    },
    async createUPIAccount(account) {
        const payload = {
            user_id: account.user_id,
            provider: account.provider || "Custom",
            upi_id: account.upi_id,
            phone: account.phone || null,
            qr_code_url: account.qr_code_url || account.qr_code || null,
            sell_enabled: typeof account.sell_enabled === "boolean" ? account.sell_enabled : true,
            buy_enabled: typeof account.buy_enabled === "boolean" ? account.buy_enabled : true,
            is_active: typeof account.is_active === "boolean" ? account.is_active : true
        };
        const { data, error } = await supabaseClient.from("upi_accounts").insert([payload]).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async addUpiAccount(account) {
        return this.createUPIAccount(account);
    },
    async getUPIAccounts(userId) {
        const { data, error } = await supabaseClient.from("upi_accounts").select("*").eq("user_id", userId).order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },
    async getUpiAccountsByUserId(userId) {
        return this.getUPIAccounts(userId);
    },
    async updateUPIAccount(id, updates) {
        const { data, error } = await supabaseClient.from("upi_accounts").update(updates).eq("id", id).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async getBanners() {
        const { data, error } = await supabaseClient.from("banners").select("*").eq("is_active", true).order("order_index", { ascending: true });
        return { data: data || [], error: pErr(error) };
    },

    // orders
    async createOrder(order) {
        // Hard lock: do not allow creating a new order while an existing one is pending or pending verification.
        const lock = await this.checkPendingOrders(order.user_id);
        if (lock && lock.data) {
            return { data: null, error: "You already have a pending order. Please wait for verification." };
        }

        const payload = {
            user_id: order.user_id,
            order_item_id: order.order_item_id || null,
            amount: n(order.amount),
            reward: n(order.reward || 0),
            quota: n(order.quota || 0),
            currency: order.currency || "INR",
            type: order.type || "buy",
            status: order.status || ORDER_STATUS.PENDING,
            created_at: order.created_at || new Date().toISOString()
        };
        const { data, error } = await supabaseClient.from("orders").insert([payload]).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async getOrderById(orderId) {
        const { data, error } = await supabaseClient.from("orders").select("*").eq("id", orderId).limit(1).maybeSingle();
        return { data: data || null, error: pErr(error) };
    },
    async getOrdersByUserId(userId) {
        const { data, error } = await supabaseClient.from("orders").select("*").eq("user_id", userId).order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },
    async getOrders(userId) {
        return this.getOrdersByUserId(userId);
    },
    async getAllOrders(userId) {
        return this.getOrdersByUserId(userId);
    },
    async getOrdersByStatus(status, userId) {
        let q = supabaseClient.from("orders").select("*").eq("status", status);
        if (userId) q = q.eq("user_id", userId);
        const { data, error } = await q.order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },
    async getOrdersByType(type, userId) {
        let q = supabaseClient.from("orders").select("*").eq("type", type);
        if (userId) q = q.eq("user_id", userId);
        const { data, error } = await q.order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },
    async updateOrder(orderId, updates) {
        const { data, error } = await supabaseClient.from("orders").update(updates).eq("id", orderId).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async deleteOrder(orderId) {
        const { data, error } = await supabaseClient.from("orders").delete().eq("id", orderId);
        return { data: data || null, error: pErr(error) };
    },
    async checkPendingOrders(userId) {
        const { data, error } = await supabaseClient
            .from("orders")
            .select("*")
            .eq("user_id", userId)
            .in("status", [ORDER_STATUS.PENDING, ORDER_STATUS.PENDING_VERIFICATION])
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
        return { data: data || null, error: pErr(error) };
    },

    // payments
    async createPaymentRecord(payment) {
        const payload = {
            user_id: payment.user_id,
            order_id: payment.order_id || null,
            amount: n(payment.amount),
            screenshot_url: payment.screenshot_url || null,
            utr_number: payment.utr_number || null,
            payment_method: payment.payment_method || "UPI",
            status: payment.status || ORDER_STATUS.PENDING,
            created_at: payment.created_at || new Date().toISOString()
        };
        const { data, error } = await supabaseClient.from("payments").insert([payload]).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async getPaymentByOrderId(orderId) {
        const { data, error } = await supabaseClient.from("payments").select("*").eq("order_id", orderId).order("created_at", { ascending: false }).limit(1).maybeSingle();
        return { data: data || null, error: pErr(error) };
    },
    async updatePayment(paymentId, updates) {
        const { data, error } = await supabaseClient.from("payments").update(updates).eq("id", paymentId).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async getPaymentsByUserId(userId) {
        const { data, error } = await supabaseClient.from("payments").select("*").eq("user_id", userId).order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },

    // transactions + settlements
    async createTransaction(tx) {
        const payload = {
            user_id: tx.user_id,
            order_id: tx.order_id || null,
            amount: n(tx.amount),
            type: tx.type || "order_payment",
            status: tx.status || ORDER_STATUS.PAID,
            description: tx.description || null,
            created_at: tx.created_at || new Date().toISOString()
        };
        return withTable(TABLES.transactions, "transactions", async (t) => {
            const { data, error } = await supabaseClient.from(t).insert([payload]).select().single();
            if (!error) return { data: data || null, error: null };
            // legacy table may not have order_id/status
            const legacy = { user_id: payload.user_id, amount: payload.amount, type: payload.type, description: payload.description, created_at: payload.created_at };
            const out = await supabaseClient.from(t).insert([legacy]).select().single();
            return { data: out.data || null, error: pErr(out.error) };
        });
    },
    async transactionExistsForOrder(orderId, type) {
        const out = await withTable(TABLES.transactions, "transactions", async (t) => {
            const { data, error } = await supabaseClient.from(t).select("id").eq("order_id", orderId).eq("type", type).limit(1).maybeSingle();
            if (error) return { data: null, error: pErr(error) };
            return { data: !!data, error: null };
        });
        if (out.error && /column .*order_id.*does not exist/i.test(String(out.error))) {
            return { data: false, error: null };
        }
        return { data: !!out.data, error: out.error };
    },
    async getTransactionsByUserId(userId) {
        return withTable(TABLES.transactions, "transactions", async (t) => {
            const { data, error } = await supabaseClient.from(t).select("*").eq("user_id", userId).order("created_at", { ascending: false });
            return { data: data || [], error: pErr(error) };
        });
    },
    async fetchTransactions(userId) {
        const out = await this.getTransactionsByUserId(userId);
        const list = Array.isArray(out.data) ? out.data.map((row) => ({
            id: row.id,
            user_id: row.user_id,
            order_id: row.order_id || null,
            amount: n(row.amount),
            type: row.type || "order_payment",
            status: row.status || ORDER_STATUS.PAID,
            created_at: row.created_at || new Date().toISOString()
        })) : [];

        const [deposits, withdrawals, payments] = await Promise.all([
            supabaseClient.from("deposits").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
            supabaseClient.from("withdrawals").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
            supabaseClient
                .from("payments")
                .select("id,user_id,order_id,amount,status,created_at")
                .eq("user_id", userId)
                .in("status", [ORDER_STATUS.PENDING, ORDER_STATUS.PENDING_VERIFICATION])
                .order("created_at", { ascending: false })
        ]);
        if (!deposits.error && Array.isArray(deposits.data)) {
            deposits.data.forEach((d) => list.push({ id: d.id, user_id: d.user_id, order_id: null, amount: n(d.amount), type: "deposit", status: d.status || ORDER_STATUS.PAID, created_at: d.created_at }));
        }
        if (!withdrawals.error && Array.isArray(withdrawals.data)) {
            withdrawals.data.forEach((w) => list.push({ id: w.id, user_id: w.user_id, order_id: null, amount: n(w.amount), type: "withdraw", status: w.status || ORDER_STATUS.PAID, created_at: w.created_at }));
        }
        if (!payments.error && Array.isArray(payments.data)) {
            payments.data.forEach((p) => {
                const raw = String(p.status || ORDER_STATUS.PENDING).toLowerCase();
                list.push({
                    id: p.id,
                    user_id: p.user_id,
                    order_id: p.order_id || null,
                    amount: n(p.amount),
                    type: "order_payment",
                    // UI expects "pending" / "paid" / "cancelled". Keep pending here.
                    status: raw === ORDER_STATUS.PAID ? ORDER_STATUS.PAID : ORDER_STATUS.PENDING,
                    created_at: p.created_at || new Date().toISOString(),
                    raw_status: raw
                });
            });
        }
        list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        return { data: list, error: out.error };
    },

    // deposits
    async getDepositsByUserId(userId) {
        const { data, error } = await supabaseClient
            .from("deposits")
            .select("id,user_id,amount,status,created_at")
            .eq("user_id", userId)
            .order("created_at", { ascending: true });
        if (error && missingTable(error)) {
            // Some schemas don't have a deposits table; callers may use the transactions table instead.
            return { data: [], error: null };
        }
        return { data: data || [], error: pErr(error) };
    },

    // recharge bonus tasks (auto-credited)
    async getRechargeBonusClaims(userId) {
        const { data, error } = await supabaseClient
            .from("recharge_bonus_claims")
            .select("*")
            .eq("user_id", userId)
            .order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },
    async ensureRechargeBonusClaim(claim) {
        const payload = {
            user_id: claim.user_id,
            task_key: String(claim.task_key || ""),
            required_amount: n(claim.required_amount),
            bonus_amount: n(claim.bonus_amount),
            deposit_id: claim.deposit_id || null,
            status: "pending",
            created_at: claim.created_at || new Date().toISOString()
        };
        const { data, error } = await supabaseClient
            .from("recharge_bonus_claims")
            .insert([payload])
            .select()
            .single();
        if (!error) return { data: data || null, error: null };
        if (!isConflict(error)) return { data: null, error: pErr(error) };

        // Already exists; fetch it.
        const existing = await supabaseClient
            .from("recharge_bonus_claims")
            .select("*")
            .eq("user_id", payload.user_id)
            .eq("task_key", payload.task_key)
            .limit(1)
            .maybeSingle();
        return { data: existing.data || null, error: pErr(existing.error) };
    },
    async updateRechargeBonusClaim(id, updates) {
        const { data, error } = await supabaseClient
            .from("recharge_bonus_claims")
            .update(updates)
            .eq("id", id)
            .select()
            .single();
        return { data: data || null, error: pErr(error) };
    },
    async updateOrderStatus(orderId, status) {
        const next = String(status || "").toLowerCase();
        if (![ORDER_STATUS.PENDING, ORDER_STATUS.PENDING_VERIFICATION, ORDER_STATUS.PAID, ORDER_STATUS.CANCELLED].includes(next)) {
            return { data: null, error: "Invalid order status" };
        }

        const current = await this.getOrderById(orderId);
        if (!current.data) return { data: null, error: current.error || "Order not found" };
        const prev = String(current.data.status || ORDER_STATUS.PENDING).toLowerCase();

        const updated = await this.updateOrder(orderId, { status: next });
        if (updated.error || !updated.data) return { data: null, error: updated.error || "Unable to update order" };

        if (prev !== ORDER_STATUS.PAID && next === ORDER_STATUS.PAID) {
            const exists = await this.transactionExistsForOrder(orderId, "order_payment");
            if (exists.error) return { data: updated.data, error: exists.error };
            if (!exists.data) {
                const amount = n(current.data.amount);
                const reward = n(current.data.reward);
                const creditAmount = amount + reward;
                const w = await this.walletDelta(current.data.user_id, creditAmount);
                if (w.error) return { data: updated.data, error: w.error };
                const t = await this.createTransaction({
                    user_id: current.data.user_id,
                    order_id: current.data.id,
                    amount: creditAmount,
                    type: "order_payment",
                    status: ORDER_STATUS.PAID,
                    description: "Order + reward credited"
                });
                if (t.error) return { data: updated.data, error: t.error };
            }

            // Apply referral commissions (best-effort if schema exists).
            const rc = await this.applyReferralCommissionsForOrder(current.data);
            if (rc && rc.error) return { data: updated.data, error: rc.error };
        }
        return { data: updated.data, error: null };
    },

    async applyReferralCommissionsForOrder(orderRow) {
        if (!orderRow || !orderRow.user_id) return { data: null, error: null };
        // Only for Buy transactions (commission base is order amount).
        if (String(orderRow.type || "").toLowerCase() !== "buy") return { data: null, error: null };

        const buyerRes = await this.getUser(orderRow.user_id);
        if (buyerRes.error || !buyerRes.data) return { data: null, error: buyerRes.error || "Buyer not found" };
        const referredBy = String(buyerRes.data.referred_by || "").trim().toUpperCase();
        if (!referredBy) return { data: null, error: null };

        const directRes = await this.getUserByReferralCode(referredBy);
        if (directRes.error) return { data: null, error: directRes.error };
        if (!directRes.data) return { data: null, error: null };

        let indirectUser = null;
        const directReferredBy = String(directRes.data.referred_by || "").trim().toUpperCase();
        if (directReferredBy) {
            const indirectRes = await this.getUserByReferralCode(directReferredBy);
            if (indirectRes.error) return { data: null, error: indirectRes.error };
            indirectUser = indirectRes.data || null;
        }

        const baseAmount = n(orderRow.amount);
        const directAmount = Math.round(baseAmount * 0.01 * 100) / 100;
        const indirectAmount = Math.round(baseAmount * 0.005 * 100) / 100;

        // Insert commission rows (idempotent via unique constraint) then credit wallets and write transactions.
        const out = [];
        const createdAt = new Date().toISOString();

        const applyOne = async (receiverUser, level, rate, amount) => {
            if (!receiverUser || !receiverUser.id) return null;
            if (amount <= 0) return null;

            const payload = {
                user_id: receiverUser.id,
                source_user_id: orderRow.user_id,
                source_type: "order",
                source_id: String(orderRow.id),
                order_id: orderRow.id,
                level: level,
                rate: rate,
                base_amount: baseAmount,
                amount: amount,
                status: "credited",
                created_at: createdAt
            };

            const ins = await supabaseClient
                .from("referral_commissions")
                .insert([payload])
                .select()
                .single();

            if (ins.error) {
                if (isConflict(ins.error)) return null;
                if (missingTable(ins.error)) return { error: pErr(ins.error) };
                return { error: pErr(ins.error) };
            }

            const w = await this.walletDelta(receiverUser.id, amount);
            if (w.error) return { error: w.error };

            const tx = await this.createTransaction({
                user_id: receiverUser.id,
                order_id: orderRow.id,
                amount: amount,
                type: "referral_commission",
                status: ORDER_STATUS.PAID,
                description: "Referral L" + String(level) + " commission (" + String(rate * 100) + "%) from " + String(orderRow.id)
            });
            if (tx.error) return { error: tx.error };

            return ins.data || null;
        };

        const d = await applyOne(directRes.data, 1, 0.01, directAmount);
        if (d && d.error) return { data: null, error: d.error };
        if (d) out.push(d);

        const ind = await applyOne(indirectUser, 2, 0.005, indirectAmount);
        if (ind && ind.error) return { data: null, error: ind.error };
        if (ind) out.push(ind);

        return { data: out, error: null };
    },

    async getReferralEarnings(userId) {
        const { data, error } = await supabaseClient
            .from("referral_commissions")
            .select("amount,level,status")
            .eq("user_id", userId)
            .eq("status", "credited");
        if (error) return { data: null, error: pErr(error) };
        const rows = Array.isArray(data) ? data : [];
        const direct = rows.filter((r) => Number(r.level) === 1).reduce((s, r) => s + n(r.amount), 0);
        const indirect = rows.filter((r) => Number(r.level) === 2).reduce((s, r) => s + n(r.amount), 0);
        return { data: { direct_amount: direct, indirect_amount: indirect, total_amount: direct + indirect }, error: null };
    },

    // payment proof submission: move order into pending verification (no wallet credit until admin marks paid).
    async submitPaymentProof(orderId, paymentInput) {
        const order = await this.getOrderById(orderId);
        if (!order.data) return { data: null, error: order.error || "Order not found" };
        if (String(order.data.status || "").toLowerCase() === ORDER_STATUS.CANCELLED) {
            return { data: null, error: "Cancelled order cannot be submitted" };
        }
        if (String(order.data.status || "").toLowerCase() === ORDER_STATUS.PAID) {
            return { data: order.data, error: null };
        }

        const existing = await this.getPaymentByOrderId(orderId);
        if (existing.error) return { data: null, error: existing.error };
        if (existing.data) {
            const upd = await this.updatePayment(existing.data.id, {
                status: ORDER_STATUS.PENDING_VERIFICATION,
                utr_number: paymentInput.utr_number || existing.data.utr_number || null,
                screenshot_url: paymentInput.screenshot_url || existing.data.screenshot_url || null,
                payment_method: paymentInput.payment_method || existing.data.payment_method || "UPI"
            });
            if (upd.error) return { data: null, error: upd.error };
        } else {
            const crt = await this.createPaymentRecord({
                user_id: order.data.user_id,
                order_id: orderId,
                amount: order.data.amount,
                utr_number: paymentInput.utr_number || null,
                screenshot_url: paymentInput.screenshot_url || null,
                payment_method: paymentInput.payment_method || "UPI",
                status: ORDER_STATUS.PENDING_VERIFICATION
            });
            if (crt.error) return { data: null, error: crt.error };
        }

        return this.updateOrderStatus(orderId, ORDER_STATUS.PENDING_VERIFICATION);
    },
    async payOrder(orderId, paymentInput) {
        const order = await this.getOrderById(orderId);
        if (!order.data) return { data: null, error: order.error || "Order not found" };
        if (String(order.data.status || "").toLowerCase() === ORDER_STATUS.CANCELLED) {
            return { data: null, error: "Cancelled order cannot be paid" };
        }
        const existing = await this.getPaymentByOrderId(orderId);
        if (existing.data) {
            const upd = await this.updatePayment(existing.data.id, {
                status: ORDER_STATUS.PAID,
                utr_number: paymentInput.utr_number || existing.data.utr_number || null,
                screenshot_url: paymentInput.screenshot_url || existing.data.screenshot_url || null,
                payment_method: paymentInput.payment_method || existing.data.payment_method || "UPI"
            });
            if (upd.error) return { data: null, error: upd.error };
        } else {
            const crt = await this.createPaymentRecord({
                user_id: order.data.user_id,
                order_id: orderId,
                amount: order.data.amount,
                utr_number: paymentInput.utr_number || null,
                screenshot_url: paymentInput.screenshot_url || null,
                payment_method: paymentInput.payment_method || "UPI",
                status: ORDER_STATUS.PAID
            });
            if (crt.error) return { data: null, error: crt.error };
        }
        return this.updateOrderStatus(orderId, ORDER_STATUS.PAID);
    },
    async cancelOrder(orderId) {
        return this.updateOrderStatus(orderId, ORDER_STATUS.CANCELLED);
    },

    // deposits / withdrawals
    async createDeposit(deposit) {
        const payload = { user_id: deposit.user_id, amount: n(deposit.amount), status: deposit.status || ORDER_STATUS.PAID, created_at: deposit.created_at || new Date().toISOString() };
        const { data, error } = await supabaseClient.from("deposits").insert([payload]).select().single();
        if (error) return { data: null, error: pErr(error) };
        if (payload.status === ORDER_STATUS.PAID) {
            await this.walletDelta(payload.user_id, payload.amount);
            await this.createTransaction({ user_id: payload.user_id, amount: payload.amount, type: "deposit", status: ORDER_STATUS.PAID, description: "Wallet deposit" });
        }
        return { data: data || null, error: null };
    },
    async createWithdrawal(withdrawal) {
        const amount = n(withdrawal.amount);
        const wallet = await this.getWalletByUserId(withdrawal.user_id);
        if (n(wallet.data && wallet.data.balance) < amount) return { data: null, error: "Insufficient wallet balance" };
        const payload = { user_id: withdrawal.user_id, amount, status: withdrawal.status || ORDER_STATUS.PAID, created_at: withdrawal.created_at || new Date().toISOString() };
        const { data, error } = await supabaseClient.from("withdrawals").insert([payload]).select().single();
        if (error) return { data: null, error: pErr(error) };
        if (payload.status === ORDER_STATUS.PAID) {
            await this.walletDelta(payload.user_id, -amount);
            await this.createTransaction({ user_id: payload.user_id, amount, type: "withdraw", status: ORDER_STATUS.PAID, description: "Wallet withdrawal" });
        }
        return { data: data || null, error: null };
    },

    // misc app features
    async completeTask(taskData) {
        const payload = {
            user_id: taskData.user_id,
            task_name: taskData.task_name,
            reward: n(taskData.reward || 0),
            completion_date: taskData.completion_date || new Date().toISOString().slice(0, 10),
            completed_at: taskData.completed_at || new Date().toISOString()
        };
        const { data, error } = await supabaseClient.from("task_completions").insert([payload]).select().single();
        return { data: data || null, error: pErr(error) };
    },
    async getTaskCompletionsByUserId(userId) {
        const { data, error } = await supabaseClient.from("task_completions").select("*").eq("user_id", userId).order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },
    async getDailyTasks() {
        const out = await withTable(TABLES.tasks, "tasks", async (t) => {
            const { data, error } = await supabaseClient.from(t).select("*");
            return { data: data || [], error: pErr(error) };
        });
        if (!out.error) return out;
        if (missingTable(out.error) || /No compatible table found/i.test(String(out.error))) {
            return { data: [], error: null };
        }
        return out;
    },
    async getTeamMembers(userId) {
        const me = await this.getUser(userId);
        const code = me.data && me.data.referral_code ? me.data.referral_code : null;
        if (!code) return { data: [], error: null };
        const { data, error } = await supabaseClient.from("users").select("*").eq("referred_by", code).order("created_at", { ascending: false });
        return { data: data || [], error: pErr(error) };
    },
    async getReferralStats(userId) {
        const me = await this.getUser(userId);
        const code = me.data && me.data.referral_code ? String(me.data.referral_code) : "";
        if (!code) {
            return { data: { referral_code: "", direct_count: 0, indirect_count: 0 }, error: null };
        }

        const directRes = await supabaseClient
            .from("users")
            .select("id,referral_code")
            .eq("referred_by", code);
        if (directRes.error) {
            return { data: null, error: pErr(directRes.error) };
        }

        const direct = Array.isArray(directRes.data) ? directRes.data : [];
        const directCodes = direct.map((u) => u && u.referral_code ? String(u.referral_code) : "").filter(Boolean);

        let indirectCount = 0;
        if (directCodes.length > 0) {
            const indirectRes = await supabaseClient
                .from("users")
                .select("id")
                .in("referred_by", directCodes);
            if (indirectRes.error) {
                return { data: null, error: pErr(indirectRes.error) };
            }
            indirectCount = Array.isArray(indirectRes.data) ? indirectRes.data.length : 0;
        }

        return {
            data: {
                referral_code: code,
                direct_count: direct.length,
                indirect_count: indirectCount
            },
            error: null
        };
    },
    async getTodayProfit(userId) {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        const { data, error } = await supabaseClient
            .from("orders")
            .select("reward")
            .eq("user_id", userId)
            .eq("status", ORDER_STATUS.PAID)
            .gte("created_at", start.toISOString());

        const orderProfit = Array.isArray(data) ? data.reduce((s, row) => s + n(row.reward), 0) : 0;

        let taskProfit = 0;
        const todayKey = new Date().toISOString().slice(0, 10);
        const tasksRes = await supabaseClient
            .from("task_completions")
            .select("reward")
            .eq("user_id", userId)
            .eq("completion_date", todayKey);
        if (!tasksRes.error) {
            taskProfit = Array.isArray(tasksRes.data) ? tasksRes.data.reduce((s, row) => s + n(row.reward), 0) : 0;
        }

        let bonusProfit = 0;
        const txOut = await withTable(TABLES.transactions, "transactions", async (t) => {
            const base = supabaseClient
                .from(t)
                .select("amount,type,created_at")
                .eq("user_id", userId)
                .eq("type", "recharge_bonus")
                .gte("created_at", start.toISOString());
            const res = await base;
            if (!res.error) return { data: res.data || [], error: null };

            // Legacy table may not have status/order_id, but it should have the selected columns.
            return { data: [], error: pErr(res.error) };
        });
        if (!txOut.error) {
            bonusProfit = Array.isArray(txOut.data) ? txOut.data.reduce((s, row) => s + n(row.amount), 0) : 0;
        }

        return { data: { profit: orderProfit + taskProfit + bonusProfit }, error: pErr(error) };
    },
    async getYesterdayProfit(userId) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const y = new Date(today.getTime() - 86400000);
        const { data, error } = await supabaseClient
            .from("orders")
            .select("reward")
            .eq("user_id", userId)
            .eq("status", ORDER_STATUS.PAID)
            .gte("created_at", y.toISOString())
            .lt("created_at", today.toISOString());

        const orderProfit = Array.isArray(data) ? data.reduce((s, row) => s + n(row.reward), 0) : 0;

        let taskProfit = 0;
        const yKey = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        const tasksRes = await supabaseClient
            .from("task_completions")
            .select("reward")
            .eq("user_id", userId)
            .eq("completion_date", yKey);
        if (!tasksRes.error) {
            taskProfit = Array.isArray(tasksRes.data) ? tasksRes.data.reduce((s, row) => s + n(row.reward), 0) : 0;
        }

        let bonusProfit = 0;
        const txOut = await withTable(TABLES.transactions, "transactions", async (t) => {
            const base = supabaseClient
                .from(t)
                .select("amount,type,created_at")
                .eq("user_id", userId)
                .eq("type", "recharge_bonus")
                .gte("created_at", y.toISOString())
                .lt("created_at", today.toISOString());
            const res = await base;
            if (!res.error) return { data: res.data || [], error: null };
            return { data: [], error: pErr(res.error) };
        });
        if (!txOut.error) {
            bonusProfit = Array.isArray(txOut.data) ? txOut.data.reduce((s, row) => s + n(row.amount), 0) : 0;
        }

        return { data: { profit: orderProfit + taskProfit + bonusProfit }, error: pErr(error) };
    },

    // Profile statistics for a date range.
    // - fromISO/toISO: used for timestamp tables (orders/transactions/withdrawals)
    // - dateFrom/dateTo: used for task_completions.completion_date (YYYY-MM-DD)
    async getProfileStatistics(userId, fromISO, toISO, dateFrom, dateTo) {
        const [ordersRes, withdrawalsRes, bonusRes, tasksRes, sellOrdersRes] = await Promise.all([
            supabaseClient
                .from("orders")
                .select("id,amount,reward,currency,type,status,created_at")
                .eq("user_id", userId)
                .eq("status", ORDER_STATUS.PAID)
                .gte("created_at", fromISO)
                .lt("created_at", toISO),
            supabaseClient
                .from("withdrawals")
                .select("id,amount,status,created_at")
                .eq("user_id", userId)
                .eq("status", ORDER_STATUS.PAID)
                .gte("created_at", fromISO)
                .lt("created_at", toISO),
            withTable(TABLES.transactions, "transactions", async (t) => {
                const { data, error } = await supabaseClient
                    .from(t)
                    .select("id,amount,type,status,created_at")
                    .eq("user_id", userId)
                    .eq("type", "recharge_bonus")
                    .gte("created_at", fromISO)
                    .lt("created_at", toISO);
                return { data: data || [], error: pErr(error) };
            }),
            supabaseClient
                .from("task_completions")
                .select("id,reward,completion_date")
                .eq("user_id", userId)
                .gte("completion_date", dateFrom)
                .lte("completion_date", dateTo),
            // Optional sell orders if your schema stores sells in orders table.
            supabaseClient
                .from("orders")
                .select("id,amount,type,status,created_at")
                .eq("user_id", userId)
                .eq("type", "sell")
                .eq("status", ORDER_STATUS.PAID)
                .gte("created_at", fromISO)
                .lt("created_at", toISO)
        ]);

        const ordersErr = pErr(ordersRes.error);
        const withdrawalsErr = pErr(withdrawalsRes.error);
        const tasksErr = pErr(tasksRes.error);
        const sellOrdersErr = pErr(sellOrdersRes.error);
        const bonusErr = bonusRes && bonusRes.error ? pErr(bonusRes.error) : null;
        if (ordersErr) return { data: null, error: ordersErr };
        if (withdrawalsErr) return { data: null, error: withdrawalsErr };
        if (tasksErr) return { data: null, error: tasksErr };
        if (sellOrdersErr) return { data: null, error: sellOrdersErr };
        if (bonusErr) return { data: null, error: bonusErr };

        const orders = Array.isArray(ordersRes.data) ? ordersRes.data : [];
        const withdrawals = Array.isArray(withdrawalsRes.data) ? withdrawalsRes.data : [];
        const tasks = Array.isArray(tasksRes.data) ? tasksRes.data : [];
        const bonusTx = Array.isArray(bonusRes.data) ? bonusRes.data : [];
        const sellOrders = Array.isArray(sellOrdersRes.data) ? sellOrdersRes.data : [];

        const buyInr = orders.filter((o) => String(o.type || "").toLowerCase() === "buy" && String(o.currency || "").toUpperCase() === "INR");
        const buyUsdt = orders.filter((o) => String(o.type || "").toLowerCase() === "buy" && String(o.currency || "").toUpperCase() === "USDT");

        const buyInrAmount = buyInr.reduce((s, o) => s + n(o.amount), 0);
        const buyUsdtAmount = buyUsdt.reduce((s, o) => s + n(o.amount), 0);

        const orderEarnings = orders.reduce((s, o) => s + n(o.reward), 0);
        const orderEarningsCount = orders.filter((o) => n(o.reward) > 0).length;

        const taskEarnings = tasks.reduce((s, t) => s + n(t.reward), 0);
        const taskEarningsCount = tasks.length;

        const bonusEarnings = bonusTx.reduce((s, t) => s + n(t.amount), 0);
        const bonusEarningsCount = bonusTx.length;

        const earningsAmount = orderEarnings + taskEarnings + bonusEarnings;
        const earningsCount = orderEarningsCount + taskEarningsCount + bonusEarningsCount;

        const withdrawalsAmount = withdrawals.reduce((s, w) => s + n(w.amount), 0);
        const sellOrdersAmount = sellOrders.reduce((s, o) => s + n(o.amount), 0);
        const sellAmount = withdrawalsAmount + sellOrdersAmount;
        const sellCount = withdrawals.length + sellOrders.length;

        return {
            data: {
                buy_inr: { amount: buyInrAmount, count: buyInr.length },
                buy_usdt: { amount: buyUsdtAmount, count: buyUsdt.length },
                earnings: { amount: earningsAmount, count: earningsCount },
                sell: { amount: sellAmount, count: sellCount }
            },
            error: null
        };
    },

    // storage
    async uploadFileToBucket(bucket, path, file) {
        const { error } = await supabaseClient.storage.from(bucket).upload(path, file, { upsert: false });
        if (error) return { data: null, error: pErr(error) };
        const { data } = supabaseClient.storage.from(bucket).getPublicUrl(path);
        return { data: data ? data.publicUrl : null, error: null };
    },
    async uploadPaymentScreenshot(file, userId) {
        if (!file) return { data: null, error: "No file provided" };
        let upload = file;
        if (typeof file === "string" && file.startsWith("data:")) {
            const arr = file.split(",");
            const mime = arr[0].match(/:(.*?);/)[1];
            const bstr = atob(arr[1]);
            let len = bstr.length;
            const bytes = new Uint8Array(len);
            while (len--) bytes[len] = bstr.charCodeAt(len);
            upload = new Blob([bytes], { type: mime });
            upload.name = "payment-proof.png";
        }
        const safeName = String(upload.name || "proof.png").replace(/[^a-zA-Z0-9_.-]/g, "_");
        const path = "payments/" + userId + "/" + Date.now() + "_" + safeName;
        return this.uploadFileToBucket("payment-screenshots", path, upload);
    }
};

async function getUserData(userId) {
    return db.getUser(userId);
}
async function createOrder(orderData) {
    return db.createOrder(orderData);
}
async function updateOrderStatus(orderId, status) {
    return db.updateOrderStatus(orderId, status);
}
async function fetchTransactions(userId) {
    return db.fetchTransactions(userId);
}

window.connectSupabase = connectSupabase;
window.initSupabase = initSupabase;
window.getUserData = getUserData;
window.createOrder = createOrder;
window.updateOrderStatus = updateOrderStatus;
window.fetchTransactions = fetchTransactions;
window.db = db;
