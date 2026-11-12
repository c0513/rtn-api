const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getPool: getBossGrantDb } = require('./db');
const { createAccountRouter, getAuthenticatedUser, RTN_ADMIN_EMAIL } = require('./account');
require('./rtn-email-crm').start();
const { getPromo, listPromos, savePromo, disablePromo } = require('./promo-codes');
const { installCartMarketingRoutes, markCheckoutByEmail } = require('./abandoned-cart-marketing');
const { getReplenishmentPlan } = require('./replenishment-policy');
const { sendPaidOrderConfirmation } = require('./rtn-order-mail');
const { install: installReplenishmentMarketing, recordPaidPurchase } = require('./replenishment-marketing');
const { startMonitor: startSafeRouteMonitor, getStatus: getSafeRouteMonitorStatus } = require('./saferoute-monitor');
const { installSiteSupport } = require('./site-support');
const { createWarehouseRouter, syncWarehouseStocks } = require('./rtn-warehouse');
const { createBitrixWarehouseAppRouter } = require('./rtn-bitrix-warehouse-app');
const {
    awardReferralCoinsForPayment,
    resolveReferralCode,
    getReferralCheckoutTerms,
    getAccountBitrixProfile,
    getAccountMemberStatuses,
    getAccountBossAccess
} = require('./rtn-bitrix-account');
const {
    touchUserPurchaseActivity
} = require('./loyalty');

const app = express();

app.use(express.json({ limit: '12mb' }));
app.use(express.urlencoded({ extended: true, limit: '12mb' }));

// Личный кабинет RTN.PRO: отдельный CORS с credentials для серверной сессии.
// Маршрут ставим до общего permissive CORS, чтобы preflight не перехватывался им.
app.use(
    '/api/account',
    cors({
        origin: true,
        credentials: true
    }),
    createAccountRouter()
);

app.use(
    '/api/warehouse',
    cors({
        origin: true,
        credentials: true
    }),
    createWarehouseRouter()
);

app.use(
    '/api/warehouse-bitrix',
    cors({
        origin: true,
        credentials: true
    }),
    createBitrixWarehouseAppRouter()
);

// Private routes must only accept credentialed browser requests from RTN.PRO.
// The public CORS middleware below must NOT override these response headers.
const privateOrigins = new Set(['https://rtn.pro', 'https://www.rtn.pro']);
const privateCors = cors({
    origin(origin, callback) {
        callback(null, !origin || privateOrigins.has(origin));
    },
    credentials: true
});
app.use('/api/admin', privateCors);
app.use('/api/marketing', privateCors);
const publicCors = cors();
app.use((req, res, next) => {
    if (req.path === '/api/admin' || req.path.startsWith('/api/admin/') ||
        req.path === '/api/marketing' || req.path.startsWith('/api/marketing/')) {
        return next();
    }
    return publicCors(req, res, next);
});

// ALL sensitive /api/admin endpoints require an authenticated, email-verified
// BOSS role from Bitrix24. The browser only controls presentation, not access.
// This server check is authoritative; frontend link visibility is not security.
// NOTE: requireBossForPromos is a hoisted function declaration below.
app.use('/api/admin', requireBossForPromos);
app.get('/api/admin/access', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    return res.json({ok:true,role:'BOSS'});
});


// ============================================================
// НАСТРОЙКИ
// ============================================================

const CDEK_ACCOUNT = process.env.CDEK_ACCOUNT;
const CDEK_SECRET = process.env.CDEK_SECRET;

const RTN_FULFILLMENT_STORE = 'SuppStore';
const RTN_FULFILLMENT_CITY = 'Санкт-Петербург';
const RTN_FULFILLMENT_ADDRESS = 'Санкт-Петербург, улица Маршала Казакова, 58';

function normalizeEnvValue(value) {
    let result = String(value || '')
        .replace(/^\uFEFF/, '')
        .trim();

    if (
        result.length >= 2 &&
        (
            (result.startsWith('"') && result.endsWith('"')) ||
            (result.startsWith("'") && result.endsWith("'"))
        )
    ) {
        result = result.slice(1, -1).trim();
    }

    return result;
}

const RAW_YOOKASSA_SHOP_ID =
    process.env.YOOKASSA_SHOP_ID ||
    process.env.SHOP_ID ||
    '';

const RAW_YOOKASSA_SECRET_KEY =
    process.env.YOOKASSA_SECRET_KEY ||
    process.env.SECRET_KEY ||
    '';

const YOOKASSA_SHOP_ID =
    normalizeEnvValue(
        RAW_YOOKASSA_SHOP_ID
    );

const YOOKASSA_SECRET_KEY =
    normalizeEnvValue(
        RAW_YOOKASSA_SECRET_KEY
    );


const TELEGRAM_BOT_TOKEN =
    normalizeEnvValue(
        process.env.RTN_TELEGRAM_BOT_TOKEN ||
        process.env.TELEGRAM_BOT_TOKEN ||
        process.env.TG_BOT_TOKEN ||
        ''
    );

const TELEGRAM_CHAT_ID =
    normalizeEnvValue(
        process.env.RTN_TELEGRAM_CHAT_ID ||
        process.env.TELEGRAM_CHAT_ID ||
        process.env.TG_CHAT_ID ||
        ''
    );

const PLENOSHNAYA_TG_BOT_TOKEN =
    normalizeEnvValue(
        process.env.PLENOSHNAYA_TG_BOT_TOKEN ||
        ''
    );

const PLENOSHNAYA_TG_CHAT_ID =
    normalizeEnvValue(
        process.env.PLENOSHNAYA_TG_CHAT_ID ||
        ''
    );

const PLENOSHNAYA_IDENTITY_SECRET =
    normalizeEnvValue(
        process.env.PLENOSHNAYA_IDENTITY_SECRET ||
        PLENOSHNAYA_TG_BOT_TOKEN ||
        ''
    );

const PLENOSHNAYA_YCLIENTS_COMPANY_ID =
    Number(
        process.env.PLENOSHNAYA_YCLIENTS_COMPANY_ID ||
        1291516
    );

const PLENOSHNAYA_YCLIENTS_WEBHOOK_SECRET =
    normalizeEnvValue(
        process.env.PLENOSHNAYA_YCLIENTS_WEBHOOK_SECRET ||
        ''
    );

const FRONTEND_URL = process.env.FRONTEND_URL || 'https://rtn.pro';
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || 'https://rhino-api-yrfq.onrender.com').replace(/\/$/, '');

const BITRIX_WEBHOOK_URL =
    (process.env.BITRIX_WEBHOOK_URL || '').replace(/\/+$/, '');

const BITRIX_CATEGORY_ID =
    Number(process.env.BITRIX_CATEGORY_ID || 0);

const BITRIX_STAGE_NEW =
    process.env.BITRIX_STAGE_NEW || 'NEW';

const BITRIX_STAGE_PAID =
    process.env.BITRIX_STAGE_PAID || 'PREPARATION';

const BITRIX_CATALOG_IBLOCK_ID =
    Number(process.env.BITRIX_CATALOG_IBLOCK_ID || 0);

const BITRIX_ASSIGNED_BY_ID =
    Number(process.env.BITRIX_ASSIGNED_BY_ID || 0);

const BITRIX_PAID_BACKFILL_MODE =
    normalizeEnvValue(
        process.env.BITRIX_PAID_BACKFILL_MODE ||
        ''
    ).toLowerCase();

const BITRIX_DELIVERY_FIX_MODE =
    normalizeEnvValue(
        process.env.BITRIX_DELIVERY_FIX_MODE ||
        ''
    ).toLowerCase();

const BITRIX_DELIVERY_CLEANUP_MODE =
    normalizeEnvValue(
        process.env.BITRIX_DELIVERY_CLEANUP_MODE ||
        ''
    ).toLowerCase();

const BITRIX_CDEK_DOCS_MODE =
    normalizeEnvValue(
        process.env.BITRIX_CDEK_DOCS_MODE ||
        ''
    ).toLowerCase();

const BITRIX_CONTACT_REPAIR_MODE =
    normalizeEnvValue(
        process.env.BITRIX_CONTACT_REPAIR_MODE ||
        ''
    ).toLowerCase();

const CDEK_API = 'https://api.cdek.ru/v2';

const CDEK_PICKUP_MODE =
    normalizeEnvValue(
        process.env.CDEK_PICKUP_MODE ||
        ''
    ).toLowerCase();

const CDEK_FROM_ADDRESS =
    normalizeEnvValue(
        process.env.CDEK_FROM_ADDRESS ||
        'Санкт-Петербург, улица Маршала Казакова, 58с1'
    );


const SAFEROUTE_TOKEN =
    normalizeEnvValue(
        process.env.SAFEROUTE_TOKEN ||
        ''
    );

const SAFEROUTE_SHOP_ID =
    Number(
        normalizeEnvValue(
            process.env.SAFEROUTE_SHOP_ID ||
            ''
        )
    ) || 0;

let saferouteApiPromise = null;

async function getSafeRouteApi() {
    if (!saferouteApiPromise) {
        saferouteApiPromise = import('saferoute-api')
            .then(module => {
                const candidates = [
                    module?.default?.default,
                    module?.default?.api,
                    module?.api,
                    module?.default,
                    module
                ];

                const api = candidates.find(candidate =>
                    candidate &&
                    typeof candidate === 'object' &&
                    candidate.widgets &&
                    candidate.user
                );

                if (!api) {
                    throw new Error(
                        'SafeRoute API export not found'
                    );
                }

                return api;
            })
            .catch(error => {
                saferouteApiPromise = null;
                throw error;
            });
    }

    return saferouteApiPromise;
}

function isSafeRouteConfigured() {
    return Boolean(
        SAFEROUTE_TOKEN &&
        SAFEROUTE_SHOP_ID
    );
}

function getSafeRouteClientIp(req) {
    return String(
        req.headers['x-forwarded-for'] ||
        req.socket?.remoteAddress ||
        ''
    )
        .split(',')[0]
        .trim();
}

function normalizeSafeRouteWidgetUrl(value) {
    const raw = String(value || '').trim();

    if (
        !raw ||
        raw.length > 300 ||
        /[\r\n]/.test(raw)
    ) {
        return '';
    }

    // SafeRoute cart/api.js обращается к apiScript внутренними
    // относительными командами, например "t-widget-settings".
    // Разрешаем только локальные route-like значения без схемы,
    // traversal и query/hash, чтобы endpoint не превратился в SSRF proxy.
    if (
        /^[a-z0-9][a-z0-9._\/-]*$/i.test(raw) &&
        !raw.includes('..') &&
        !raw.includes('://')
    ) {
        return raw;
    }

    if (
        raw.startsWith('/') &&
        !raw.includes('..') &&
        !raw.startsWith('//')
    ) {
        return raw;
    }

    if (
        /^https:\/\/api\.saferoute\.ru\/v2\//i.test(raw) ||
        /^https:\/\/(?:widgets\.)?saferoute\.ru\//i.test(raw)
    ) {
        return raw;
    }

    return '';
}

function cleanSafeRouteReference(value, max = 120) {
    return String(value || '')
        .replace(/[\r\n\t]/g, '')
        .trim()
        .slice(0, max);
}

const SAFEROUTE_WIDGET_SELECTION_TTL_MS = 30 * 60 * 1000;
const safeRouteWidgetSelections = new Map();

function normalizeSafeRouteWidgetSession(value) {
    const session = String(value || '').trim();

    if (!/^[a-z0-9_-]{12,120}$/i.test(session)) {
        return '';
    }

    return session;
}

function rememberSafeRouteWidgetSelection(session, snapshot) {
    if (!session) return;

    const now = Date.now();

    safeRouteWidgetSelections.set(session, {
        ...snapshot,
        savedAt: new Date(now).toISOString(),
        expiresAt: now + SAFEROUTE_WIDGET_SELECTION_TTL_MS
    });

    if (safeRouteWidgetSelections.size > 200) {
        for (const [key, value] of safeRouteWidgetSelections.entries()) {
            if (!value?.expiresAt || value.expiresAt <= now) {
                safeRouteWidgetSelections.delete(key);
            }
        }
    }
}

function getSafeRouteWidgetSelection(session) {
    const snapshot = safeRouteWidgetSelections.get(session);

    if (!snapshot) return null;

    if (!snapshot.expiresAt || snapshot.expiresAt <= Date.now()) {
        safeRouteWidgetSelections.delete(session);
        return null;
    }

    const { expiresAt, ...publicSnapshot } = snapshot;
    return publicSnapshot;
}

async function confirmPaidSafeRouteOrder(payment) {
    if (!isSafeRouteConfigured()) {
        return {
            ok: false,
            ignored: true,
            reason: 'not_configured'
        };
    }

    const metadata = payment?.metadata || {};
    const orderId = cleanSafeRouteReference(
        metadata.saferouteOrderId ||
        metadata.saferouteCabinetId
    );

    if (!orderId) {
        return {
            ok: false,
            ignored: true,
            reason: 'no_saferoute_order'
        };
    }

    const api = await getSafeRouteApi();

    const result = await api.widgets.updateOrder(
        orderId,
        {
            status: 'confirmed',
            paymentMethod: 'online',
            COD: false,
            cmsId: cleanSafeRouteReference(
                metadata.orderId,
                100
            ),
            payment: true
        },
        {
            token: SAFEROUTE_TOKEN,
            shopId: SAFEROUTE_SHOP_ID
        }
    );

    const status = String(result?.status || '');

    if (
        status &&
        !['success', 'ok', '200'].includes(
            status.toLowerCase()
        )
    ) {
        const error = new Error(
            result?.data?.message ||
            result?.data?.code ||
            'SafeRoute order confirmation failed'
        );
        error.safeRouteResult = result;
        throw error;
    }

    return {
        ok: true,
        orderId,
        cabinetId:
            result?.data?.cabinetId || null
    };
}

const YCP_ACCESS_TOKEN =
    normalizeEnvValue(
        process.env.YCP_ACCESS_TOKEN ||
        ''
    );

const ONEC_EXCHANGE_LOGIN =
    normalizeEnvValue(
        process.env.ONEC_EXCHANGE_LOGIN ||
        ''
    );

const ONEC_EXCHANGE_PASSWORD =
    normalizeEnvValue(
        process.env.ONEC_EXCHANGE_PASSWORD ||
        ''
    );

const ONEC_ORDER_EXPORT_ENABLED =
    String(
        process.env.ONEC_ORDER_EXPORT_ENABLED ||
        ''
    ).trim().toLowerCase() === 'true';


const ONEC_ORDER_EXPORT_ORDER_ID =
    normalizeEnvValue(
        process.env.ONEC_ORDER_EXPORT_ORDER_ID ||
        ''
    );

let onecSaleTestOrderId =
    ONEC_ORDER_EXPORT_ORDER_ID;

const BLOG_ADMIN_TOKEN = normalizeEnvValue(process.env.BLOG_ADMIN_TOKEN || '');
const BLOG_DATA_FILE = process.env.BLOG_DATA_FILE || path.join(__dirname, 'data', 'articles.json');
const ORDER_DATA_FILE = process.env.ORDER_DATA_FILE || path.join(path.dirname(BLOG_DATA_FILE), 'orders.json');

function readBlogArticles() {
    try {
        if (!fs.existsSync(BLOG_DATA_FILE)) return [];
        const parsed = JSON.parse(fs.readFileSync(BLOG_DATA_FILE, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        console.error('Blog articles read error:', error.message);
        return [];
    }
}

function writeBlogArticles(articles) {
    fs.mkdirSync(path.dirname(BLOG_DATA_FILE), { recursive: true });
    const temporaryFile = `${BLOG_DATA_FILE}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify(articles, null, 2), 'utf8');
    fs.renameSync(temporaryFile, BLOG_DATA_FILE);
}

function readOrders() {
    try {
        if (!fs.existsSync(ORDER_DATA_FILE)) return [];
        const parsed = JSON.parse(fs.readFileSync(ORDER_DATA_FILE, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        console.error('Orders read error:', error.message);
        return [];
    }
}

function writeOrders(orders) {
    fs.mkdirSync(path.dirname(ORDER_DATA_FILE), { recursive: true });
    const temporaryFile = `${ORDER_DATA_FILE}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify(orders, null, 2), 'utf8');
    fs.renameSync(temporaryFile, ORDER_DATA_FILE);
}

function cleanOrderValue(value, max = 500) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function upsertLocalOrder(update) {
    const orders = readOrders();
    const orderId = cleanOrderValue(update.orderId, 100);
    const paymentId = cleanOrderValue(update.paymentId, 100);
    const index = orders.findIndex(order =>
        (orderId && order.orderId === orderId) ||
        (paymentId && order.paymentId === paymentId)
    );
    const existing = index >= 0 ? orders[index] : {};
    const definedUpdate = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
    const now = new Date().toISOString();
    const next = {
        id: existing.id || crypto.randomUUID(),
        fulfillmentStatus: existing.fulfillmentStatus || 'new',
        paymentStatus: existing.paymentStatus || 'pending',
        createdAt: existing.createdAt || now,
        ...existing,
        ...definedUpdate,
        orderId: orderId || existing.orderId || '',
        paymentId: paymentId || existing.paymentId || '',
        updatedAt: now
    };
    if (index >= 0) orders[index] = next;
    else orders.push(next);
    writeOrders(orders);
    return next;
}

function orderFromCheckout({ orderId, amount, items, customer, delivery, comment, promoCode }) {
    return {
        orderId: cleanOrderValue(orderId, 100),
        publicOrderNumber: getPublicOrderNumber(orderId),
        amount: Math.max(0, Number(amount || 0)),
        customer: {
            name: cleanOrderValue(customer?.name, 256),
            phone: cleanOrderValue(customer?.phone, 40),
            email: cleanOrderValue(customer?.email, 254).toLowerCase()
        },
        delivery: {
            method: cleanOrderValue(delivery?.method, 100),
            address: cleanOrderValue(delivery?.address, 1000),
            city: cleanOrderValue(delivery?.city, 200),
            price: Math.max(0, Number(delivery?.price || 0)),
            provider: cleanOrderValue(delivery?.provider, 40),
            saferouteOrderId: cleanSafeRouteReference(
                delivery?.saferouteOrderId
            ),
            saferouteCabinetId: cleanSafeRouteReference(
                delivery?.saferouteCabinetId
            ),
            saferouteCheckoutSessId: cleanSafeRouteReference(
                delivery?.saferouteCheckoutSessId
            ),
            company: cleanOrderValue(
                delivery?.company,
                120
            ),
            originStore:
                cleanOrderValue(
                    delivery?.originStore,
                    120
                ) ||
                RTN_FULFILLMENT_STORE,
            originCity:
                cleanOrderValue(
                    delivery?.originCity,
                    200
                ) ||
                RTN_FULFILLMENT_CITY,
            originAddress:
                cleanOrderValue(
                    delivery?.originAddress,
                    1000
                ) ||
                RTN_FULFILLMENT_ADDRESS
        },
        items: (Array.isArray(items) ? items : []).map(item => ({
            externalId: cleanOrderValue(item?.externalId || item?.id, 150),
            name: cleanOrderValue(item?.name || item?.productName, 300),
            flavor: cleanOrderValue(item?.flavor, 200),
            quantity: Math.max(1, Math.floor(Number(item?.quantity) || 1)),
            price: Math.max(0, Number(item?.price || item?.priceNum || 0))
        })),
        comment: cleanOrderValue(comment, 2000),
        promoCode: normalizePromoCode(promoCode),
        source: 'site'
    };
}

async function syncRecentYooKassaPayments() {
    if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) return;
    const response = await axios.get('https://api.yookassa.ru/v3/payments?limit=100', {
        auth: { username: YOOKASSA_SHOP_ID, password: YOOKASSA_SECRET_KEY },
        headers: { Accept: 'application/json' },
        timeout: 15000
    });
    for (const payment of response.data?.items || []) {
        const metadata = payment.metadata || {};
        upsertLocalOrder({
            orderId: metadata.orderId || payment.id,
            paymentId: payment.id,
            publicOrderNumber: metadata.orderId
                ? getPublicOrderNumber(metadata.orderId)
                : String(payment.id || '').slice(-8).toUpperCase(),
            amount: Number(payment.amount?.value || 0),
            paymentStatus: payment.status || 'unknown',
            fulfillmentStatus: payment.status === 'canceled' ? 'cancelled' : undefined,
            paid: payment.paid === true,
            paidAt: payment.status === 'succeeded' ? payment.captured_at || payment.created_at : undefined,
            createdAt: payment.created_at,
            description: cleanOrderValue(payment.description, 500),
            customer: {
                name: cleanOrderValue(metadata.customerName, 256),
                phone: cleanOrderValue(metadata.customerPhone, 40),
                email: cleanOrderValue(metadata.customerEmail, 254).toLowerCase()
            },
            delivery: {
                method: cleanOrderValue(metadata.deliveryMethod, 100),
                address: cleanOrderValue(metadata.deliveryAddress, 1000),
                city: cleanOrderValue(metadata.deliveryCity, 200),
                price: Math.max(0, Number(metadata.deliveryPrice || 0)),
                provider: cleanOrderValue(metadata.deliveryProvider, 40),
                company: cleanOrderValue(metadata.deliveryCompany, 120),
                saferouteOrderId: cleanSafeRouteReference(metadata.saferouteOrderId),
                saferouteCabinetId: cleanSafeRouteReference(metadata.saferouteCabinetId),
                saferouteCheckoutSessId: cleanSafeRouteReference(metadata.saferouteCheckoutSessId),
                originStore: RTN_FULFILLMENT_STORE,
                originCity: RTN_FULFILLMENT_CITY,
                originAddress: RTN_FULFILLMENT_ADDRESS
            },
            promoCode: normalizePromoCode(metadata.promoCode),
            source: 'yookassa'
        });
    }
}

async function fetchAllYooKassaPayments() {
    if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) {
        throw new Error('YooKassa не настроена');
    }

    const payments = [];
    let cursor = '';
    let pages = 0;

    do {
        const params = { limit: 100 };

        if (cursor) {
            params.cursor = cursor;
        }

        let response;
        try {
            response = await axios.get(
            'https://api.yookassa.ru/v3/payments',
            {
                auth: {
                    username: YOOKASSA_SHOP_ID,
                    password: YOOKASSA_SECRET_KEY
                },
                headers: {
                    Accept: 'application/json'
                },
                params,
                timeout: 20000
            }
            );
        } catch (error) {
            if (error.response?.status === 401) {
                throw new Error('YooKassa API: 401 — ключ авторизации отклонён; проверьте YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY в Render');
            }
            throw error;
        }

        const items = Array.isArray(response.data?.items)
            ? response.data.items
            : [];

        payments.push(...items);
        pages += 1;

        cursor = String(response.data?.next_cursor || '').trim();

        if (cursor) {
            await sleep(150);
        }

        if (pages > 1000) {
            throw new Error('YooKassa pagination safety limit exceeded');
        }
    } while (cursor);

    return {
        pages,
        payments
    };
}


const SAFEROUTE_BACKFILL_MODE =
    normalizeEnvValue(
        process.env.SAFEROUTE_BACKFILL_MODE ||
        ''
    ).toLowerCase();

async function runPaidSafeRouteBackfill() {
    if (
        !['dry-run', 'execute']
            .includes(
                SAFEROUTE_BACKFILL_MODE
            )
    ) {
        return;
    }

    if (!isSafeRouteConfigured()) {
        console.error(
            'SafeRoute paid backfill: SafeRoute is not configured'
        );
        return;
    }

    try {
        const packageEntry =
            require.resolve(
                'saferoute-api'
            );

        let packageDir =
            path.dirname(
                packageEntry
            );

        while (
            packageDir !==
                path.dirname(
                    packageDir
                ) &&
            !fs.existsSync(
                path.join(
                    packageDir,
                    'package.json'
                )
            )
        ) {
            packageDir =
                path.dirname(
                    packageDir
                );
        }

        const matchedFiles = [];

        const walk = (
            dir,
            depth = 0
        ) => {
            if (
                depth > 5 ||
                matchedFiles.length >
                    120
            ) {
                return;
            }

            for (
                const entry
                of fs.readdirSync(
                    dir,
                    {
                        withFileTypes:
                            true
                    }
                )
            ) {
                const full =
                    path.join(
                        dir,
                        entry.name
                    );

                if (
                    entry.isDirectory()
                ) {
                    walk(
                        full,
                        depth + 1
                    );
                    continue;
                }

                const rel =
                    path.relative(
                        packageDir,
                        full
                    );

                if (
                    /order/i.test(
                        rel
                    ) ||
                    /package\.json$/i.test(
                        rel
                    )
                ) {
                    matchedFiles.push(
                        rel
                    );
                }
            }
        };

        walk(
            packageDir
        );

        console.log(
            'SafeRoute package inspection:',
            JSON.stringify({
                entry:
                    path.relative(
                        packageDir,
                        packageEntry
                    ),
                matchedFiles
            })
        );
    } catch (error) {
        console.warn(
            'SafeRoute package inspection warning:',
            error.message
        );
    }

    const safeRouteApi =
        await getSafeRouteApi();

    const ordersApi =
        safeRouteApi?.orders;

    const ownMethods =
        Object.keys(
            ordersApi ||
            {}
        );

    const prototypeMethods =
        ordersApi
            ? Object.getOwnPropertyNames(
                Object.getPrototypeOf(
                    ordersApi
                ) || {}
            )
            : [];

    console.log(
        'SafeRoute API orders methods:',
        JSON.stringify({
            own:
                ownMethods,
            prototype:
                prototypeMethods,
            createOrderType:
                typeof ordersApi?.createOrder
        })
    );

    if (
        typeof ordersApi?.createOrder ===
        'function'
    ) {
        console.log(
            'SafeRoute API createOrder signature:',
            String(
                ordersApi.createOrder
            ).slice(0, 2000)
        );
    }

    const paymentResult =
        await fetchAllYooKassaPayments();

    const candidates =
        paymentResult.payments.filter(
            payment => {
                const amount =
                    Number(
                        payment?.amount?.value ||
                        0
                    );

                const refunded =
                    Number(
                        payment?.refunded_amount?.value ||
                        0
                    );

                return (
                    payment?.status ===
                        'succeeded' &&
                    payment?.paid === true &&
                    amount > 0 &&
                    refunded <= 0
                );
            }
        );

    const withSafeRouteId = [];
    const withoutSafeRouteId = [];

    for (const payment of candidates) {
        const metadata =
            payment?.metadata || {};

        const safeRouteId =
            cleanSafeRouteReference(
                metadata.saferouteOrderId ||
                metadata.saferouteCabinetId
            );

        const summary = {
            paymentId:
                String(
                    payment?.id || ''
                ),
            orderId:
                cleanSafeRouteReference(
                    metadata.orderId,
                    100
                ),
            safeRouteId:
                safeRouteId || '',
            checkoutSessionId:
                cleanSafeRouteReference(
                    metadata.saferouteCheckoutSessId
                ),
            deliveryMethod:
                cleanOrderValue(
                    metadata.deliveryMethod,
                    100
                ),
            deliveryCity:
                cleanOrderValue(
                    metadata.deliveryCity,
                    200
                ),
            hasDeliveryAddress:
                Boolean(
                    cleanOrderValue(
                        metadata.deliveryAddress,
                        1000
                    )
                )
        };

        if (safeRouteId) {
            withSafeRouteId.push({
                payment,
                summary
            });
        } else {
            withoutSafeRouteId.push(
                summary
            );
        }
    }

    console.log(
        'SafeRoute paid backfill audit:',
        JSON.stringify({
            mode:
                SAFEROUTE_BACKFILL_MODE,
            yooKassaPages:
                paymentResult.pages,
            paidCandidates:
                candidates.length,
            withSafeRouteId:
                withSafeRouteId.length,
            withoutSafeRouteId:
                withoutSafeRouteId.length,
            withCheckoutSession:
                candidates.filter(
                    payment =>
                        Boolean(
                            cleanSafeRouteReference(
                                payment?.metadata
                                    ?.saferouteCheckoutSessId
                            )
                        )
                ).length,
            withoutCheckoutSession:
                candidates.filter(
                    payment =>
                        !cleanSafeRouteReference(
                            payment?.metadata
                                ?.saferouteCheckoutSessId
                        )
                ).length,
            orders:
                candidates.map(
                    payment => ({
                        orderId:
                            cleanSafeRouteReference(
                                payment?.metadata?.orderId,
                                100
                            ) ||
                            String(payment?.id || ''),
                        hasSafeRouteId:
                            Boolean(
                                cleanSafeRouteReference(
                                    payment?.metadata
                                        ?.saferouteOrderId ||
                                    payment?.metadata
                                        ?.saferouteCabinetId
                                )
                            ),
                        hasCheckoutSession:
                            Boolean(
                                cleanSafeRouteReference(
                                    payment?.metadata
                                        ?.saferouteCheckoutSessId
                                )
                            ),
                        deliveryMethod:
                            cleanOrderValue(
                                payment?.metadata
                                    ?.deliveryMethod,
                                100
                            )
                    })
                )
        })
    );

    if (
        SAFEROUTE_BACKFILL_MODE !==
        'execute'
    ) {
        return;
    }

    let confirmed = 0;
    let failed = 0;
    const errors = [];

    for (
        const {
            payment,
            summary
        }
        of withSafeRouteId
    ) {
        try {
            const result =
                await confirmPaidSafeRouteOrder(
                    payment
                );

            if (result?.ok) {
                confirmed += 1;

                try {
                    upsertLocalOrder({
                        orderId:
                            summary.orderId,
                        paymentId:
                            summary.paymentId,
                        saferouteOrderId:
                            result.orderId ||
                            summary.safeRouteId,
                        saferouteCabinetId:
                            result.cabinetId ||
                            '',
                        saferouteConfirmedAt:
                            new Date()
                                .toISOString()
                    });
                } catch (
                    storageError
                ) {
                    console.warn(
                        'SafeRoute backfill local order update warning:',
                        storageError.message
                    );
                }
            }
        } catch (error) {
            failed += 1;

            errors.push({
                orderId:
                    summary.orderId ||
                    summary.paymentId,
                message:
                    cleanOrderValue(
                        error?.message ||
                        'SafeRoute confirmation failed',
                        300
                    )
            });
        }

        await sleep(150);
    }

    console.log(
        'SafeRoute paid backfill result:',
        JSON.stringify({
            attempted:
                withSafeRouteId.length,
            confirmed,
            failed,
            skippedNoSafeRouteId:
                withoutSafeRouteId.length,
            errors
        })
    );
}

async function fetchAllYooKassaReceipts() {
    if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) {
        throw new Error('YooKassa не настроена');
    }

    const receipts = [];
    let cursor = '';
    let pages = 0;

    do {
        const params = { limit: 100 };

        if (cursor) {
            params.cursor = cursor;
        }

        const response = await axios.get(
            'https://api.yookassa.ru/v3/receipts',
            {
                auth: {
                    username: YOOKASSA_SHOP_ID,
                    password: YOOKASSA_SECRET_KEY
                },
                headers: {
                    Accept: 'application/json'
                },
                params,
                timeout: 20000
            }
        );

        const items = Array.isArray(response.data?.items)
            ? response.data.items
            : [];

        receipts.push(...items);
        pages += 1;

        cursor = String(response.data?.next_cursor || '').trim();

        if (cursor) {
            await sleep(150);
        }

        if (pages > 1000) {
            throw new Error('YooKassa receipts pagination safety limit exceeded');
        }
    } while (cursor);

    return {
        pages,
        receipts
    };
}


const CDEK_BACKFILL_MODE =
    normalizeEnvValue(
        process.env.CDEK_BACKFILL_MODE ||
        ''
    ).toLowerCase();

function cdekBackfillClean(value, max = 500) {
    return String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

function cdekBackfillNormalizeAddress(value) {
    return cdekBackfillClean(value, 1000)
        .toUpperCase()
        .replace(/Ё/g, 'Е')
        .replace(/РОССИЯ/g, ' ')
        .replace(/\bГ\.?\s+/g, ' ')
        .replace(/[^0-9A-ZА-Я]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cdekBackfillResponseErrors(data) {
    const errors = [];

    for (const request of Array.isArray(data?.requests) ? data.requests : []) {
        for (const error of Array.isArray(request?.errors) ? request.errors : []) {
            const message =
                cdekBackfillClean(
                    error?.message ||
                    error?.code ||
                    'CDEK request error',
                    300
                );

            if (message) errors.push(message);
        }
    }

    for (const error of Array.isArray(data?.errors) ? data.errors : []) {
        const message =
            cdekBackfillClean(
                error?.message ||
                error?.code ||
                'CDEK error',
                300
            );

        if (message) errors.push(message);
    }

    return errors;
}

async function cdekBackfillResolveCity(token, cityName) {
    const query =
        cdekBackfillClean(cityName, 200);

    if (!query) return null;

    const response =
        await axios.get(
            `${CDEK_API}/location/suggest/cities`,
            {
                headers: {
                    Authorization:
                        `Bearer ${token}`
                },
                params: {
                    name: query,
                    country_code: 'RU'
                },
                timeout: 10000
            }
        );

    const candidates =
        Array.isArray(response.data)
            ? response.data
            : [];

    if (!candidates.length) {
        return null;
    }

    const normalizedQuery =
        query
            .toUpperCase()
            .replace(/Ё/g, 'Е');

    const exact =
        candidates.find(item =>
            String(item?.full_name || '')
                .toUpperCase()
                .replace(/Ё/g, 'Е')
                .startsWith(normalizedQuery)
        );

    const selected =
        exact ||
        candidates[0];

    const code =
        Number(selected?.code || 0);

    if (!code) return null;

    return {
        code,
        fullName:
            cdekBackfillClean(
                selected?.full_name ||
                query,
                300
            )
    };
}

async function cdekBackfillResolvePickupPoint(
    token,
    cityCode,
    deliveryAddress
) {
    const expected =
        cdekBackfillNormalizeAddress(
            deliveryAddress
        );

    if (!expected) return null;

    const response =
        await axios.get(
            `${CDEK_API}/deliverypoints`,
            {
                headers: {
                    Authorization:
                        `Bearer ${token}`
                },
                params: {
                    city_code:
                        Number(cityCode),
                    type:
                        'PVZ'
                },
                timeout:
                    15000
            }
        );

    const points =
        Array.isArray(response.data)
            ? response.data
            : [];

    let best = null;

    for (const point of points) {
        const address =
            cdekBackfillClean(
                point?.location?.address ||
                point?.location?.address_full ||
                '',
                1000
            );

        const normalized =
            cdekBackfillNormalizeAddress(
                address
            );

        if (!normalized) continue;

        let score = 0;

        if (normalized === expected) {
            score = 100;
        } else if (
            normalized.includes(expected) ||
            expected.includes(normalized)
        ) {
            score = 90;
        } else {
            const expectedNumbers =
                expected.match(/\d+[A-ZА-Я]?/g) ||
                [];

            const pointNumbers =
                normalized.match(/\d+[A-ZА-Я]?/g) ||
                [];

            const numberMatches =
                expectedNumbers.filter(number =>
                    pointNumbers.includes(number)
                ).length;

            const expectedWords =
                expected
                    .split(' ')
                    .filter(word =>
                        word.length >= 4
                    );

            const pointWords =
                new Set(
                    normalized
                        .split(' ')
                        .filter(Boolean)
                );

            const wordMatches =
                expectedWords.filter(word =>
                    pointWords.has(word)
                ).length;

            if (
                expectedNumbers.length > 0 &&
                numberMatches ===
                    expectedNumbers.length
            ) {
                score += 55;
            }

            if (wordMatches >= 2) {
                score +=
                    Math.min(
                        35,
                        wordMatches * 10
                    );
            }
        }

        if (
            !best ||
            score > best.score
        ) {
            best = {
                score,
                code:
                    cdekBackfillClean(
                        point?.code,
                        100
                    ),
                address
            };
        }
    }

    if (
        !best ||
        best.score < 70 ||
        !best.code
    ) {
        return null;
    }

    return best;
}

function cdekBackfillEstimateUnitWeight(name) {
    const source =
        cdekBackfillClean(name, 300)
            .toUpperCase()
            .replace(/Ё/g, 'Е');

    const gramMatch =
        source.match(
            /(\d{2,5})\s*(?:Г|G)(?:\b|Р)/
        );

    if (gramMatch) {
        const grams =
            Number(gramMatch[1]);

        if (
            Number.isFinite(grams) &&
            grams >= 50 &&
            grams <= 10000
        ) {
            return grams;
        }
    }

    if (
        source.includes('ГЕЙНЕР') ||
        source.includes('GAINER')
    ) {
        return 3000;
    }

    if (
        source.includes('ПРОТЕИН') ||
        source.includes('WHEY')
    ) {
        return 900;
    }

    if (
        source.includes('АМИЛОПЕКТИН')
    ) {
        return 1000;
    }

    if (
        source.includes('BCAA') ||
        source.includes('БЦАА') ||
        source.includes('КРЕАТИН')
    ) {
        return 300;
    }

    if (
        source.includes('АРГИНИН')
    ) {
        return 150;
    }

    if (
        source.includes('FURY') ||
        source.includes('ПРЕДТРЕН')
    ) {
        return 225;
    }

    if (
        source.includes('КАПС')
    ) {
        return 250;
    }

    return 500;
}

function cdekBackfillPackageFromReceipt(
    receipt,
    orderId
) {
    const physicalItems =
        (Array.isArray(receipt?.items)
            ? receipt.items
            : [])
            .filter(item => {
                const description =
                    cdekBackfillClean(
                        item?.description,
                        300
                    );

                return (
                    item?.payment_subject !==
                        'service' &&
                    !description
                        .toUpperCase()
                        .startsWith(
                            'ДОСТАВКА'
                        )
                );
            });

    if (!physicalItems.length) {
        return null;
    }

    const items = [];
    let totalWeight = 250;
    let totalUnits = 0;

    for (const item of physicalItems) {
        const name =
            cdekBackfillClean(
                item?.description ||
                'Товар RTN.PRO',
                255
            );

        const amount =
            Math.max(
                1,
                Math.round(
                    Number(
                        item?.quantity ||
                        1
                    )
                )
            );

        const cost =
            Math.max(
                0,
                Number(
                    item?.amount?.value ||
                    0
                )
            );

        const unitWeight =
            cdekBackfillEstimateUnitWeight(
                name
            );

        totalWeight +=
            unitWeight *
            amount;

        totalUnits +=
            amount;

        items.push({
            name,
            ware_key:
                'RTN-' +
                crypto
                    .createHash('sha1')
                    .update(name)
                    .digest('hex')
                    .slice(0, 16),
            payment: {
                value: 0
            },
            cost:
                Number(
                    cost.toFixed(2)
                ),
            weight:
                unitWeight,
            amount
        });
    }

    return {
        number:
            cdekBackfillClean(
                orderId,
                30
            ) ||
            '1',
        weight:
            Math.max(
                500,
                Math.round(
                    totalWeight
                )
            ),
        length:
            totalUnits >= 5
                ? 45
                : 35,
        width:
            totalUnits >= 5
                ? 35
                : 25,
        height:
            totalUnits >= 5
                ? 30
                : 20,
        items
    };
}

async function cdekBackfillFindExisting(
    token,
    imNumber
) {
    try {
        const response =
            await axios.get(
                `${CDEK_API}/orders`,
                {
                    headers: {
                        Authorization:
                            `Bearer ${token}`
                    },
                    params: {
                        im_number:
                            imNumber
                    },
                    timeout:
                        10000
                }
            );

        const entity =
            response.data?.entity ||
            null;

        if (
            entity &&
            (
                entity.uuid ||
                entity.cdek_number
            )
        ) {
            return entity;
        }

        return null;
    } catch (error) {
        if (
            error.response?.status === 404
        ) {
            return null;
        }

        const data =
            error.response?.data;

        const errors =
            cdekBackfillResponseErrors(
                data
            );

        if (
            error.response?.status === 400 &&
            errors.some(message =>
                /не найден|not found/i.test(
                    message
                )
            )
        ) {
            return null;
        }

        throw error;
    }
}


async function runCdekPickupRepairAndIntake() {
    if (CDEK_PICKUP_MODE !== 'execute') {
        return;
    }

    const token =
        await getCdekToken();

    const paymentResult =
        await fetchAllYooKassaPayments();

    const paidDeliveries =
        paymentResult.payments.filter(payment => {
            const metadata =
                payment?.metadata || {};

            const amount =
                Number(
                    payment?.amount?.value ||
                    0
                );

            const refunded =
                Number(
                    payment?.refunded_amount?.value ||
                    0
                );

            const deliveryMethod =
                String(
                    metadata.deliveryMethod ||
                    ''
                );

            return (
                payment?.status === 'succeeded' &&
                payment?.paid === true &&
                amount > 0 &&
                refunded <= 0 &&
                !/САМОВЫВОЗ|SELF\s*PICKUP/i.test(
                    deliveryMethod
                )
            );
        });

    const repaired = [];
    const failed = [];
    let totalWeight = 0;
    let sender = null;

    for (const payment of paidDeliveries) {
        const orderId =
            cdekBackfillClean(
                payment?.metadata?.orderId ||
                payment?.id,
                100
            );

        try {
            const existing =
                await cdekBackfillFindExisting(
                    token,
                    orderId
                );

            if (!existing?.uuid) {
                failed.push({
                    orderId,
                    error:
                        'CDEK order not found'
                });
                continue;
            }

            const detailsResponse =
                await axios.get(
                    `${CDEK_API}/orders/${existing.uuid}`,
                    {
                        headers: {
                            Authorization:
                                `Bearer ${token}`
                        },
                        timeout:
                            10000
                    }
                );

            const entity =
                detailsResponse.data?.entity ||
                existing;

            if (
                !sender &&
                entity?.sender &&
                Array.isArray(
                    entity.sender.phones
                ) &&
                entity.sender.phones[0]?.number
            ) {
                sender =
                    entity.sender;
            }

            const packageWeight =
                (Array.isArray(entity?.packages)
                    ? entity.packages
                    : [])
                    .reduce(
                        (sum, pkg) =>
                            sum +
                            Math.max(
                                0,
                                Number(
                                    pkg?.weight ||
                                    0
                                )
                            ),
                        0
                    );

            totalWeight +=
                packageWeight;

            const patchResponse =
                await axios.patch(
                    `${CDEK_API}/orders`,
                    {
                        uuid:
                            existing.uuid,
                        from_location: {
                            code: 137,
                            city:
                                'Санкт-Петербург',
                            address:
                                CDEK_FROM_ADDRESS
                        }
                    },
                    {
                        headers: {
                            Authorization:
                                `Bearer ${token}`,
                            'Content-Type':
                                'application/json'
                        },
                        timeout:
                            15000
                    }
                );

            const patchErrors =
                cdekBackfillResponseErrors(
                    patchResponse.data ||
                    {}
                );

            if (patchErrors.length) {
                throw new Error(
                    patchErrors.join('; ')
                );
            }

            repaired.push({
                orderId,
                uuid:
                    existing.uuid,
                cdekNumber:
                    entity?.cdek_number ||
                    existing?.cdek_number ||
                    '',
                weight:
                    packageWeight
            });
        } catch (error) {
            failed.push({
                orderId,
                error:
                    cdekBackfillClean(
                        error.response?.data
                            ? JSON.stringify(
                                error.response.data
                            )
                            : error.message,
                        800
                    )
            });
        }

        await sleep(150);
    }

    if (!repaired.length) {
        console.error(
            'CDEK pickup repair failures:',
            JSON.stringify(failed)
        );
        throw new Error(
            'No CDEK orders repaired for pickup'
        );
    }

    const anchorOrder =
        repaired[0];

    let existingIntake = null;

    try {
        const intakeResponse =
            await axios.get(
                `${CDEK_API}/orders/${anchorOrder.uuid}/intakes`,
                {
                    headers: {
                        Authorization:
                            `Bearer ${token}`
                    },
                    timeout:
                        10000
                }
            );

        const entities =
            Array.isArray(
                intakeResponse.data?.entity
            )
                ? intakeResponse.data.entity
                : (
                    intakeResponse.data?.entity
                        ? [
                            intakeResponse.data.entity
                        ]
                        : []
                );

        existingIntake =
            entities.find(item =>
                item?.uuid ||
                item?.intake_number
            ) ||
            null;
    } catch (error) {
        if (
            error.response?.status !== 404
        ) {
            console.warn(
                'CDEK pickup existing intake check warning:',
                error.response?.data ||
                error.message
            );
        }
    }

    if (!sender) {
        throw new Error(
            'CDEK pickup sender contact with phone was not returned by CDEK'
        );
    }

    let intake = existingIntake;

    if (!intake) {
        const intakePayload = {
            order_uuid:
                anchorOrder.uuid,
            intake_date:
                '2026-10-01',
            intake_time_from:
                '10:00',
            intake_time_to:
                '18:00',
            name:
                `RTN.PRO — ${repaired.length} отправлений`,
            weight:
                Math.max(
                    1,
                    Math.round(
                        totalWeight
                    )
                ),
            comment:
                `Забрать всю подготовленную партию RTN.PRO: ${repaired.length} отправлений. Адрес: ${CDEK_FROM_ADDRESS}`,
            sender: {
                ...sender,
                company:
                    sender.company ||
                    'RTN.PRO / SuppStore',
                name:
                    sender.name ||
                    'RTN.PRO / SuppStore'
            },
            from_location: {
                code: 137,
                city:
                    'Санкт-Петербург',
                address:
                    CDEK_FROM_ADDRESS
            },
            need_call:
                true
        };

        const intakeResponse =
            await axios.post(
                `${CDEK_API}/intakes`,
                intakePayload,
                {
                    headers: {
                        Authorization:
                            `Bearer ${token}`,
                        'Content-Type':
                            'application/json'
                    },
                    timeout:
                        20000
                }
            );

        const intakeErrors =
            cdekBackfillResponseErrors(
                intakeResponse.data ||
                {}
            );

        if (intakeErrors.length) {
            throw new Error(
                intakeErrors.join('; ')
            );
        }

        intake =
            intakeResponse.data?.entity ||
            {};
    }

    console.log(
        'CDEK pickup batch result:',
        JSON.stringify({
            fromCityCode:
                137,
            fromAddress:
                CDEK_FROM_ADDRESS,
            pickupDate:
                '2026-10-01',
            pickupWindow:
                '10:00-18:00',
            repaired:
                repaired.length,
            failed:
                failed.length,
            totalWeight:
                Math.round(
                    totalWeight
                ),
            intakeUuid:
                intake?.uuid ||
                '',
            intakeNumber:
                intake?.intake_number ||
                intake?.number ||
                '',
            existingIntake:
                Boolean(
                    existingIntake
                ),
            errors:
                failed
        })
    );
}

async function runPaidCdekBackfill() {
    if (
        !['dry-run', 'execute'].includes(
            CDEK_BACKFILL_MODE
        )
    ) {
        return;
    }

    if (
        !CDEK_ACCOUNT ||
        !CDEK_SECRET
    ) {
        console.error(
            'CDEK paid backfill: CDEK credentials are not configured'
        );
        return;
    }

    const token =
        await getCdekToken();

    const [
        paymentResult,
        receiptResult
    ] = await Promise.all([
        fetchAllYooKassaPayments(),
        fetchAllYooKassaReceipts()
    ]);

    const receiptsByPaymentId =
        new Map();

    for (
        const receipt
        of receiptResult.receipts
    ) {
        if (
            receipt?.type === 'payment' &&
            receipt?.status === 'succeeded' &&
            receipt?.payment_id
        ) {
            receiptsByPaymentId.set(
                String(
                    receipt.payment_id
                ),
                receipt
            );
        }
    }

    const candidates =
        paymentResult.payments.filter(
            payment => {
                const amount =
                    Number(
                        payment?.amount?.value ||
                        0
                    );

                const refunded =
                    Number(
                        payment?.refunded_amount?.value ||
                        0
                    );

                return (
                    payment?.status ===
                        'succeeded' &&
                    payment?.paid === true &&
                    amount > 0 &&
                    refunded <= 0
                );
            }
        );

    const report = [];
    let ready = 0;
    let alreadyExists = 0;
    let created = 0;
    let failed = 0;
    let skipped = 0;

    for (const payment of candidates) {
        const metadata =
            payment?.metadata || {};

        const orderId =
            cdekBackfillClean(
                metadata.orderId ||
                payment?.id,
                100
            );

        const imNumber =
            cdekBackfillClean(
                orderId ||
                payment?.id,
                40
            );

        const summary = {
            orderId,
            paymentId:
                String(
                    payment?.id ||
                    ''
                ),
            deliveryMethod:
                cdekBackfillClean(
                    metadata.deliveryMethod,
                    100
                ),
            deliveryCity:
                cdekBackfillClean(
                    metadata.deliveryCity,
                    200
                ),
            deliveryAddressPreview:
                cdekBackfillClean(
                    metadata.deliveryAddress,
                    180
                ),
            status:
                ''
        };

        try {
            if (
                /САМОВЫВОЗ|SELF\s*PICKUP/i.test(
                    summary.deliveryMethod
                )
            ) {
                summary.status =
                    'skip_self_pickup';
                skipped += 1;
                report.push(summary);
                continue;
            }

            if (!imNumber) {
                summary.status =
                    'skip_no_order_number';
                skipped += 1;
                report.push(summary);
                continue;
            }

            const existing =
                await cdekBackfillFindExisting(
                    token,
                    imNumber
                );

            if (existing) {
                summary.status =
                    'already_exists';
                summary.cdekUuid =
                    existing.uuid ||
                    '';
                summary.cdekNumber =
                    existing.cdek_number ||
                    '';

                alreadyExists += 1;

                try {
                    upsertLocalOrder({
                        orderId,
                        paymentId:
                            payment?.id,
                        cdekImNumber:
                            imNumber,
                        cdekUuid:
                            existing.uuid ||
                            '',
                        cdekNumber:
                            existing.cdek_number ||
                            '',
                        cdekExportedAt:
                            new Date()
                                .toISOString()
                    });
                } catch (
                    storageError
                ) {
                    console.warn(
                        'CDEK existing order local update warning:',
                        storageError.message
                    );
                }

                report.push(summary);
                await sleep(100);
                continue;
            }

            const receipt =
                receiptsByPaymentId.get(
                    String(
                        payment?.id ||
                        ''
                    )
                );

            if (!receipt) {
                summary.status =
                    'skip_no_receipt';
                skipped += 1;
                report.push(summary);
                continue;
            }

            const recipientName =
                cdekBackfillClean(
                    metadata.customerName ||
                    'Покупатель RTN.PRO',
                    255
                );

            const recipientPhone =
                cdekBackfillClean(
                    metadata.customerPhone,
                    40
                );

            const recipientEmail =
                cdekBackfillClean(
                    metadata.customerEmail,
                    254
                );

            const deliveryAddress =
                cdekBackfillClean(
                    metadata.deliveryAddress,
                    1000
                );

            const pvzMatch =
                deliveryAddress.match(
                    /ПВЗ\s+СДЭК\s+([A-ZА-Я0-9-]+),\s*([^,()]+),/i
                );

            const inferredPickupCode =
                cdekBackfillClean(
                    pvzMatch?.[1],
                    100
                );

            const inferredCity =
                cdekBackfillClean(
                    metadata.deliveryCity ||
                    pvzMatch?.[2] ||
                    deliveryAddress
                        .split(',')[0],
                    200
                );

            if (
                !recipientPhone ||
                !inferredCity ||
                !deliveryAddress
            ) {
                summary.status =
                    'skip_missing_delivery_data';
                skipped += 1;
                report.push(summary);
                continue;
            }

            const city =
                await cdekBackfillResolveCity(
                    token,
                    inferredCity
                );

            if (!city?.code) {
                summary.status =
                    'skip_city_not_found';
                skipped += 1;
                report.push(summary);
                continue;
            }

            summary.deliveryCity =
                city.fullName ||
                inferredCity;

            const isCourier =
                /КУРЬЕР|COURIER|ДВЕР/i.test(
                    String(
                        metadata.deliveryMethod ||
                        ''
                    )
                );

            let pickupPoint =
                inferredPickupCode
                    ? {
                        code:
                            inferredPickupCode,
                        score:
                            100,
                        address:
                            deliveryAddress
                    }
                    : null;

            if (!isCourier && !pickupPoint) {
                pickupPoint =
                    await cdekBackfillResolvePickupPoint(
                        token,
                        city.code,
                        deliveryAddress
                    );

                if (!pickupPoint?.code) {
                    summary.status =
                        'skip_pickup_point_not_found';
                    skipped += 1;
                    report.push(summary);
                    continue;
                }
            }

            const parcel =
                cdekBackfillPackageFromReceipt(
                    receipt,
                    orderId
                );

            if (!parcel) {
                summary.status =
                    'skip_no_physical_items';
                skipped += 1;
                report.push(summary);
                continue;
            }

            const payload = {
                type: 1,
                number:
                    imNumber,
                tariff_code:
                    isCourier
                        ? 137
                        : 136,
                comment:
                    `RTN.PRO, оплачен онлайн, заказ ${orderId}`,
                recipient: {
                    name:
                        recipientName,
                    phones: [
                        {
                            number:
                                recipientPhone
                        }
                    ],
                    ...(recipientEmail
                        ? {
                            email:
                                recipientEmail
                        }
                        : {})
                },
                from_location: {
                    code:
                        Number(
                            process.env
                                .CDEK_FROM_CITY_CODE ||
                            44
                        )
                },
                ...(isCourier
                    ? {
                        to_location: {
                            code:
                                city.code,
                            address:
                                deliveryAddress
                        }
                    }
                    : {}),
                ...(pickupPoint
                    ? {
                        delivery_point:
                            pickupPoint.code
                    }
                    : {}),
                delivery_recipient_cost: {
                    value: 0
                },
                packages: [
                    parcel
                ]
            };

            summary.status =
                'ready';
            summary.cityCode =
                city.code;
            summary.tariffCode =
                payload.tariff_code;
            summary.deliveryPoint =
                pickupPoint?.code ||
                '';
            summary.packageWeight =
                parcel.weight;

            ready += 1;

            if (
                CDEK_BACKFILL_MODE !==
                'execute'
            ) {
                report.push(summary);
                await sleep(100);
                continue;
            }

            const createResponse =
                await axios.post(
                    `${CDEK_API}/orders`,
                    payload,
                    {
                        headers: {
                            Authorization:
                                `Bearer ${token}`,
                            'Content-Type':
                                'application/json'
                        },
                        timeout:
                            20000
                    }
                );

            const responseData =
                createResponse.data ||
                {};

            const createErrors =
                cdekBackfillResponseErrors(
                    responseData
                );

            if (createErrors.length) {
                throw new Error(
                    createErrors.join('; ')
                );
            }

            let entity =
                responseData.entity ||
                {};

            if (entity.uuid) {
                await sleep(500);

                try {
                    const details =
                        await axios.get(
                            `${CDEK_API}/orders/${entity.uuid}`,
                            {
                                headers: {
                                    Authorization:
                                        `Bearer ${token}`
                                },
                                timeout:
                                    10000
                            }
                        );

                    if (
                        details.data?.entity
                    ) {
                        entity =
                            details.data.entity;
                    }
                } catch (
                    detailsError
                ) {
                    console.warn(
                        `CDEK order ${orderId}: created, details refresh failed:`,
                        detailsError.response?.data ||
                        detailsError.message
                    );
                }
            }

            summary.status =
                'created';
            summary.cdekUuid =
                entity.uuid ||
                responseData.entity?.uuid ||
                '';
            summary.cdekNumber =
                entity.cdek_number ||
                '';

            created += 1;

            try {
                upsertLocalOrder({
                    orderId,
                    paymentId:
                        payment?.id,
                    cdekImNumber:
                        imNumber,
                    cdekUuid:
                        summary.cdekUuid,
                    cdekNumber:
                        summary.cdekNumber,
                    cdekExportedAt:
                        new Date()
                            .toISOString()
                });
            } catch (
                storageError
            ) {
                console.warn(
                    'CDEK created order local update warning:',
                    storageError.message
                );
            }
        } catch (error) {
            failed += 1;
            summary.status =
                'failed';
            summary.error =
                cdekBackfillClean(
                    error.response?.data
                        ? JSON.stringify(
                            error.response.data
                        )
                        : error.message,
                    500
                );
        }

        report.push(summary);
        await sleep(150);
    }

    console.log(
        'CDEK paid backfill audit:',
        JSON.stringify({
            mode:
                CDEK_BACKFILL_MODE,
            yooKassaPages:
                paymentResult.pages,
            receiptPages:
                receiptResult.pages,
            paidCandidates:
                candidates.length,
            ready,
            alreadyExists,
            created,
            failed,
            skipped,
            orders:
                report
        })
    );
}

// Legacy administrator entry points now use the same real-time BOSS
// authorization as the rest of /api/admin. A shared admin token or an
// email match alone must never grant access to customer information.
async function requireBlogAdmin(req, res, next) {
    return requireBossForPromos(req, res, next);
}

// Sensitive customer carts are available only to verified BOSS accounts.
installCartMarketingRoutes(app, { getAuthenticatedUser, requireAdmin: requireBossForPromos });
installReplenishmentMarketing(app, requireBossForPromos);

app.get('/api/promos/:code', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const promo = await getPromo(req.params.code);
        if (!promo?.active) return res.status(404).json({ error: 'Промокод не найден или отключён' });
        return res.json({ ok: true, code: promo.code, discountPercent: promo.discountPercent, protocol: promo.code });
    } catch (error) {
        console.error('Promo lookup failed:', error.message);
        return res.status(503).json({ error: 'Проверка промокода временно недоступна' });
    }
});
// Promo administration requires an authenticated BOSS account, checked against
// authoritative Bitrix24 membership on every request. Admin blog tokens are not accepted.
// Only roles previously verified against Bitrix can be cached.
// A short success cache prevents duplicate CRM calls on the same request;
// a bounded grace period avoids locking out verified BOSS users during a
// transient CRM timeout. Explicit non-BOSS responses revoke the cached grant.
const rtnBossCache = new Map();
const RTN_BOSS_CACHE_FRESH_MS = 2 * 60 * 1000;
const RTN_BOSS_CACHE_GRACE_MS = 10 * 60 * 1000;
// Only CRM-verified BOSS grants survive transient Bitrix outage, never more than 24h.
let bossGrantSchemaPromise = null;
async function ensureBossGrantSchema() {
    if (!bossGrantSchemaPromise) {
        bossGrantSchemaPromise = getBossGrantDb().query(
            'CREATE TABLE IF NOT EXISTS rtn_verified_boss_grants (' +
            'user_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, ' +
            'email VARCHAR(254) NOT NULL, last_verified_at DATETIME NOT NULL, ' +
            'INDEX idx_boss_grant_verified (last_verified_at)' +
            ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
        ).catch(e => {bossGrantSchemaPromise=null; throw e;});
    }
    await bossGrantSchemaPromise;
}
async function persistVerifiedBossGrant(user) {
    await ensureBossGrantSchema();
    await getBossGrantDb().execute(
        'INSERT INTO rtn_verified_boss_grants(user_id,email,last_verified_at) ' +
        'VALUES(?,?,NOW()) ON DUPLICATE KEY UPDATE email=VALUES(email),last_verified_at=NOW()',
        [user.id,String(user.email||'').toLowerCase()]
    );
}
async function revokeVerifiedBossGrant(user) {
    await ensureBossGrantSchema();
    await getBossGrantDb().execute(
        'DELETE FROM rtn_verified_boss_grants WHERE user_id=?',[user.id]
    );
}
async function loadVerifiedBossGrant(user) {
    await ensureBossGrantSchema();
    const [rows]=await getBossGrantDb().execute(
        'SELECT user_id FROM rtn_verified_boss_grants WHERE user_id=? AND email=? ' +
        'AND last_verified_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) LIMIT 1',
        [user.id,String(user.email||'').toLowerCase()]
    );
    return rows.length > 0;
}
async function requireBossForPromos(req, res, next) {
    if (req.rtnBossAuthorized) return next();
    try {
        const user = await getAuthenticatedUser(req);
        if (!user) return res.status(401).json({ error: 'Требуется вход в личный кабинет' });
        if (!user.email_verified_at) {
            return res.status(403).json({ error: 'Подтвердите email в личном кабинете RTN.PRO' });
        }
        // RTN_ADMIN_EMAIL has historically been the explicitly configured
        // site administrator. A valid, email-verified user session is required.
        if (String(user.email || '').trim().toLowerCase() === RTN_ADMIN_EMAIL) {
            req.rtnBossAuthorized = true;
            return next();
        }

        // Reuse the same authoritative CRM role that powers the account profile.
        // If the contact link is missing, resolve it by the verified email.
        const cacheKey = String(user.id) + ':' + String(user.bitrix_contact_id || '') + ':' + String(user.email || '').toLowerCase();
        const now = Date.now();
        const cached = rtnBossCache.get(cacheKey);
        if (cached?.authorized && now - cached.verifiedAt < RTN_BOSS_CACHE_FRESH_MS) {
            req.rtnBossAuthorized = true;
            return next();
        }

        try {
            const isBoss = await getAccountBossAccess(user);
            if (!isBoss) {
                rtnBossCache.delete(cacheKey);
                revokeVerifiedBossGrant(user).catch(e => console.error('BOSS grant revoke:',e.message));
                return res.status(403).json({ error: 'Доступ к админским данным только для BOSS' });
            }
            // A successful CRM role verification is required to create a stored grant.
            persistVerifiedBossGrant(user).catch(e => console.error('BOSS grant save:',e.message));
            // Prevent unbounded growth in a long-lived process.
            if (rtnBossCache.size > 2000) rtnBossCache.clear();
            rtnBossCache.set(cacheKey, { authorized: true, verifiedAt: Date.now() });
            req.rtnBossAuthorized = true;
            return next();
        } catch (bitrixError) {
            if (cached?.authorized && now - cached.verifiedAt < RTN_BOSS_CACHE_GRACE_MS) {
                console.warn('BOSS authorization using recent verified role due to Bitrix outage:', bitrixError.message);
                req.rtnBossAuthorized = true;
                return next();
            }
            // Verified CRM role from a previous process survives Render restart.
            // Unknown and explicitly revoked users cannot pass this path.
            try {
                if (await loadVerifiedBossGrant(user)) {
                    req.rtnBossAuthorized = true;
                    console.warn('BOSS authorization using stored CRM-verified grant during Bitrix outage');
                    return next();
                }
            } catch (grantError) {
                console.error('BOSS verified grant lookup error:', grantError.message);
            }
            throw bitrixError;
        }
    } catch (error) {
        console.error('BOSS admin authorization unavailable:', error.message);
        return res.status(503).json({ error: 'Bitrix24 временно не отвечает при проверке роли BOSS. Повторите позже' });
    }
}

app.get('/api/admin/saferoute/monitor', requireBossForPromos, async (_req, res) => {
    res.set('Cache-Control','no-store');
    try { return res.json({ok:true,monitor:await getSafeRouteMonitorStatus()}); }
    catch(error) {console.error('SafeRoute monitor status error:',error.message);return res.status(503).json({error:'Мониторинг недоступен'});}
});

app.get('/api/admin/promos', requireBossForPromos, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { return res.json({ promos: await listPromos() }); }
    catch (error) { console.error('Promo list failed:', error.message); return res.status(503).json({ error: 'Не удалось получить промокоды' }); }
});
app.put('/api/admin/promos/:code', requireBossForPromos, async (req, res) => {
    try {
        const promo = await savePromo(req.params.code, req.body?.percent, req.body?.active !== false);
        return res.json({ ok: true, promo });
    } catch (error) {
        console.error('Promo update failed:', error.message);
        return res.status(error.status || 503).json({ error: error.status ? error.message : 'Не удалось сохранить промокод' });
    }
});
app.delete('/api/admin/promos/:code', requireBossForPromos, async (req, res) => {
    try {
        const promo = await disablePromo(req.params.code);
        return res.json({ ok: true, promo });
    } catch (error) {
        console.error('Promo disable failed:', error.message);
        return res.status(error.status || 503).json({ error: error.status ? error.message : 'Не удалось отключить промокод' });
    }
});

function normalizeBlogArticle(input, existing = {}) {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const slug = clean(input.slug).toLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        throw new Error('Slug должен состоять из латинских букв, цифр и дефисов');
    }
    const title = clean(input.title);
    const excerpt = clean(input.excerpt);
    const imageUrl = clean(input.imageUrl);
    const content = (Array.isArray(input.content) ? input.content : [])
        .map(item => clean(item))
        .filter(Boolean);
    if (!title || !excerpt || !imageUrl || content.length === 0) {
        throw new Error('Заполните заголовок, описание, изображение и текст статьи');
    }
    const now = new Date().toISOString();
    const status = input.status === 'published' ? 'published' : 'draft';
    return {
        ...existing,
        id: existing.id || `article-${Date.now()}`,
        slug,
        category: clean(input.category) || 'НОВОСТИ',
        categoryColor: /^#[0-9a-f]{6}$/i.test(input.categoryColor || '') ? input.categoryColor : '#00F0FF',
        title,
        excerpt,
        readTime: clean(input.readTime) || `${Math.max(1, Math.ceil(content.join(' ').split(/\s+/).length / 180))} МИН`,
        date: clean(input.date) || new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Europe/Moscow' }).format(new Date()).toUpperCase(),
        datePublished: existing.datePublished || (status === 'published' ? now : ''),
        dateModified: now,
        imageUrl,
        tags: (Array.isArray(input.tags) ? input.tags : String(input.tags || '').split(','))
            .map(item => clean(item).toUpperCase()).filter(Boolean).slice(0, 10),
        content,
        status
    };
}

const YCP_API_TOKEN =
    normalizeEnvValue(
        process.env.YCP_API_TOKEN ||
        ''
    );

const YCP_WAREHOUSE_ID =
    normalizeEnvValue(
        process.env.YCP_WAREHOUSE_ID ||
        'rtn-main'
    );

const YCP_WAREHOUSE_TITLE =
    normalizeEnvValue(
        process.env.YCP_WAREHOUSE_TITLE ||
        'RTN.PRO / SuppStore'
    );

const YCP_WAREHOUSE_ADDRESS =
    normalizeEnvValue(
        process.env.YCP_WAREHOUSE_ADDRESS ||
        'Санкт-Петербург, улица Маршала Казакова, 58'
    );

const YCP_DEFAULT_STOCK =
    Math.max(
        0,
        Number(
            process.env.YCP_DEFAULT_STOCK ||
            0
        ) || 0
    );

const {
    YCP_PRODUCTS,
    YCP_PRODUCTS_BY_ID
} = require('./ycp-catalog');


// ============================================================
// BITRIX24
// ============================================================

function isBitrixConfigured() {
    return Boolean(BITRIX_WEBHOOK_URL);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryableBitrixError(error) {
    const status = Number(error?.response?.status || 0);

    return (
        error?.code === 'ECONNABORTED' ||
        error?.code === 'ECONNRESET' ||
        error?.code === 'ETIMEDOUT' ||
        status === 429 ||
        status >= 500
    );
}

async function bitrixCall(method, params = {}) {
    if (!isBitrixConfigured()) {
        throw new Error('BITRIX_WEBHOOK_URL не настроен');
    }

    const isSlowUserFieldMethod =
        /\.userfield\.(add|update)$/.test(method);

    const timeout =
        isSlowUserFieldMethod
            ? 60000
            : 30000;

    // add может успеть выполниться в Bitrix, даже если ответ потерялся.
    // Для таких методов автоматический повтор способен создать дубль.
    const canRetry =
        !method.endsWith('.add') &&
        !/\.userfield\.update$/.test(method);

    const maxAttempts =
        canRetry ? 3 : 1;

    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
            const response = await axios.post(
                `${BITRIX_WEBHOOK_URL}/${method}.json`,
                params,
                {
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    timeout
                }
            );

            if (response.data?.error) {
                const description =
                    response.data?.error_description ||
                    response.data?.error ||
                    'Bitrix24 API error';

                const error =
                    new Error(description);

                error.bitrixError =
                    response.data?.error;

                throw error;
            }

            return response.data?.result;

        } catch (error) {
            lastError = error;

            if (
                attempt >= maxAttempts ||
                !isRetryableBitrixError(error)
            ) {
                throw error;
            }

            const waitMs =
                1200 * attempt;

            console.warn(
                `Bitrix24 ${method}: временная ошибка, повтор ${attempt + 1}/${maxAttempts} через ${waitMs}ms`
            );

            await sleep(waitMs);
        }
    }

    throw lastError;
}


const RTN_PRODUCTS = [
    { externalId: 'whey-caramel', name: 'WHEY PRO', flavor: 'СОЛЁНАЯ КАРАМЕЛЬ', price: 2990 },
    { externalId: 'whey-lemon', name: 'WHEY PRO', flavor: 'ЛИМОННЫЙ МУСС', price: 2990 },
    { externalId: 'whey-raspberry', name: 'WHEY PRO', flavor: 'МАЛИНА В БЕЛОМ ШОКОЛАДЕ', price: 2990 },

    { externalId: 'mass-choco', name: 'MASS GAINER', flavor: 'ШОКОЛАД', price: 4190 },
    { externalId: 'mass-lemon', name: 'MASS GAINER', flavor: 'ЛИМОННЫЙ МУСС', price: 4190 },
    { externalId: 'mass-caramel', name: 'MASS GAINER', flavor: 'СОЛЁНАЯ КАРАМЕЛЬ', price: 4190 },
    { externalId: 'mass-raspberry', name: 'MASS GAINER', flavor: 'МАЛИНА В БЕЛОМ ШОКОЛАДЕ', price: 4190 },

    { externalId: 'pre-cola', name: 'PREWORKOUT', flavor: 'МАРМЕЛАДНАЯ КОЛА', price: 1990 },
    { externalId: 'pre-orange', name: 'PREWORKOUT', flavor: 'АПЕЛЬСИН', price: 1990 },
    { externalId: 'pre-bubblegum', name: 'PREWORKOUT', flavor: 'БАБЛ-ГАМ', price: 1990 },

    { externalId: 'creatine-orange', name: 'CREATINE', flavor: 'АПЕЛЬСИН', price: 1390 },
    { externalId: 'creatine-wildberries', name: 'CREATINE', flavor: 'ЛЕСНЫЕ ЯГОДЫ', price: 1390 },
    { externalId: 'creatine-apple', name: 'CREATINE', flavor: 'ЯБЛОКО', price: 1390 },
    { externalId: 'creatine-neutral', name: 'CREATINE', flavor: 'БЕЗ ВКУСА', price: 1390 },

    { externalId: 'bcaa-wildberries', name: 'BCAA', flavor: 'ЛЕСНЫЕ ЯГОДЫ', price: 1190 },
    { externalId: 'bcaa-lime', name: 'BCAA', flavor: 'ЛИМОН-ЛАЙМ', price: 1190 },
    { externalId: 'bcaa-grapefruit', name: 'BCAA', flavor: 'ГРЕЙПФРУТ', price: 1190 },
    { externalId: 'bcaa-currant', name: 'BCAA', flavor: 'ЧЁРНАЯ СМОРОДИНА', price: 1190 },

    { externalId: 'arg-wildberries', name: 'AAKG', flavor: 'ЛЕСНЫЕ ЯГОДЫ', price: 1090 },
    { externalId: 'arg-lime', name: 'AAKG', flavor: 'ЛИМОН-ЛАЙМ', price: 1090 },
    { externalId: 'arg-grapefruit', name: 'AAKG', flavor: 'ГРЕЙПФРУТ', price: 1090 },
    { externalId: 'arg-currant', name: 'AAKG', flavor: 'ЧЁРНАЯ СМОРОДИНА', price: 1090 },

    { externalId: 'amylo-neutral', name: 'AMYLOPECTIN', flavor: 'БЕЗ ВКУСА', price: 890 },
    { externalId: 'magnesium-caps', name: 'MAGNESIUM', flavor: 'ГЛИЦИНАТ, 120 КАПСУЛ', price: 890 },
    { externalId: 'chondro-caps', name: 'JOINT SUPPORT', flavor: '120 КАПСУЛ', price: 1590 },
    { externalId: 'omega3-caps', name: 'OMEGA-3', flavor: '90 КАПСУЛ', price: 790 }
];

const BITRIX_PRODUCT_XML_PREFIX = 'RTN:';
const bitrixProductIdCache = new Map();
let bitrixCatalogContextPromise = null;
let bitrixStartupSyncPromise = null;

function normalizeProductText(value) {
    return String(value || '')
        .trim()
        .toUpperCase()
        .replace(/Ё/g, 'Е')
        .replace(/\s+/g, ' ');
}

function productDisplayName(product) {
    return `${product.name} — ${product.flavor}`;
}

function productXmlId(externalId) {
    return `${BITRIX_PRODUCT_XML_PREFIX}${externalId}`;
}

function productCode(externalId) {
    return `rtn-${String(externalId || '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 90)}`;
}

function findRtnProductForOrderItem(item = {}) {
    const externalId = String(
        item.externalId ||
        item.productExternalId ||
        item.id ||
        ''
    ).trim();

    if (externalId) {
        const exact = RTN_PRODUCTS.find(
            product => product.externalId === externalId
        );
        if (exact) return exact;
    }

    const itemName = normalizeProductText(item.name);
    const itemFlavor = normalizeProductText(item.flavor);

    const aliases = {
        'ПРЕДТРЕН': 'PREWORKOUT',
        'ПРЕДТРЕН RAGE': 'PREWORKOUT',
        'КРЕАТИН': 'CREATINE',
        'БЦАА': 'BCAA',
        'АРГИНИН ААКГ': 'AAKG',
        'АРГИНИН': 'AAKG',
        'АМИЛОПЕКТИН': 'AMYLOPECTIN',
        'МАГНИЙ': 'MAGNESIUM',
        'ХОНДРОПРОТЕКТОР': 'JOINT SUPPORT',
        'ОМЕГА-3': 'OMEGA-3'
    };

    const normalizedName = aliases[itemName] || itemName;

    return RTN_PRODUCTS.find(product => {
        if (normalizeProductText(product.name) !== normalizedName) {
            return false;
        }

        if (!itemFlavor) {
            return true;
        }

        return normalizeProductText(product.flavor) === itemFlavor;
    }) || null;
}

function rtnProductFromReceiptDescription(description) {
    const normalized = normalizeProductText(description)
        .replace(/&/g, 'AND')
        .replace(/\s+/g, ' ')
        .trim();

    const exactMap = {
        'MASS GAINER (СОЛЕНАЯ КАРАМЕЛЬ)': 'mass-caramel',
        'WHEY PRO (WHITE CHOCOLATE AND RASPBERRY)': 'whey-raspberry',
        'WHEY PRO (МАЛИНА В БЕЛОМ ШОКОЛАДЕ)': 'whey-raspberry',
        'WHEY PRO (ЛИМОННЫЙ МУСС)': 'whey-lemon',
        'WHEY PRO (СОЛЕНАЯ КАРАМЕЛЬ)': 'whey-caramel',
        'MAGNESIUM GLYCINATE (120 КАПСУЛ)': 'magnesium-caps',
        'КРЕАТИН (ЯБЛОКО)': 'creatine-apple',
        'КРЕАТИН (ЛЕСНЫЕ ЯГОДЫ)': 'creatine-wildberries',
        'КРЕАТИН (АПЕЛЬСИН)': 'creatine-orange',
        'BCAA (ГРЕЙПФРУТ)': 'bcaa-grapefruit',
        'БЦАА (ГРЕЙПФРУТ)': 'bcaa-grapefruit',
        'БЦАА (ЛИМОН-ЛАЙМ)': 'bcaa-lime',
        'AAKG (ГРЕЙПФРУТ)': 'arg-grapefruit',
        'АРГИНИН ААКГ (ГРЕЙПФРУТ)': 'arg-grapefruit',
        'АРГИНИН ААКГ (ЛИМОН-ЛАЙМ)': 'arg-lime',
        'АРГИНИН ААКГ (ЧЕРНАЯ СМОРОДИНА)': 'arg-currant',
        'RHINO FURY (АПЕЛЬСИН)': 'pre-orange',
        'ПРЕДТРЕН (АПЕЛЬСИН)': 'pre-orange',
        'ПРЕДТРЕН (МАРМЕЛАДНАЯ КОЛА)': 'pre-cola',
        'ХОНДРОПРОТЕКТОР (КОМПЛЕКС 120 КАПС)': 'chondro-caps',
        'ОМЕГА-3 (90 КАПС)': 'omega3-caps',
        'OMEGA-3 35% (90 КАПСУЛ)': 'omega3-caps',
        'АМИЛОПЕКТИН (БЕЗ ВКУСА)': 'amylo-neutral'
    };

    const externalId = exactMap[normalized];

    if (!externalId) {
        return null;
    }

    return RTN_PRODUCTS.find(
        product => product.externalId === externalId
    ) || null;
}

function legacyOrderFromYooKassaReceipt(payment, receipt) {
    const metadata = payment?.metadata || {};
    const rawItems = Array.isArray(receipt?.items)
        ? receipt.items
        : [];

    const aggregatedItems = new Map();
    let deliveryPrice = 0;

    for (const receiptItem of rawItems) {
        const description = String(
            receiptItem?.description || ''
        ).trim();

        const quantity = Math.max(
            1,
            Number(receiptItem?.quantity || 1)
        );

        const paidUnitPrice = Math.max(
            0,
            Number(receiptItem?.amount?.value || 0)
        );

        const isDelivery =
            receiptItem?.payment_subject === 'service' ||
            normalizeProductText(description).startsWith('ДОСТАВКА');

        if (isDelivery) {
            deliveryPrice += paidUnitPrice * quantity;
            continue;
        }

        const product =
            rtnProductFromReceiptDescription(description);

        const key = product?.externalId || description;

        const existing = aggregatedItems.get(key);

        const item = {
            externalId: product?.externalId || '',
            name: product?.name || description,
            flavor: product?.flavor || '',
            quantity,
            // Для исторической сделки сохраняем базовую цену каталога.
            // Финальная сумма и скидка берутся из реальной оплаты YooKassa.
            price: product?.price || paidUnitPrice
        };

        if (existing) {
            existing.quantity += quantity;
        } else {
            aggregatedItems.set(key, item);
        }
    }

    const items = Array.from(aggregatedItems.values());

    const receiptTotal = rawItems.reduce(
        (sum, item) =>
            sum +
            Math.max(1, Number(item?.quantity || 1)) *
            Math.max(0, Number(item?.amount?.value || 0)),
        0
    );

    const paymentAmount = Math.max(
        0,
        Number(payment?.amount?.value || 0)
    );

    if (Math.abs(receiptTotal - paymentAmount) > 0.01) {
        throw new Error(
            `Чек не сходится с платежом ${payment?.id}: ${receiptTotal} != ${paymentAmount}`
        );
    }

    if (!items.length) {
        throw new Error(
            `В чеке платежа ${payment?.id} нет товарных позиций`
        );
    }

    return {
        orderId:
            String(metadata.orderId || payment?.id || '').trim(),

        amount:
            paymentAmount,

        items,

        customer: {
            name:
                String(metadata.customerName || '').trim(),

            phone:
                String(metadata.customerPhone || '').trim(),

            email:
                String(metadata.customerEmail || '')
                    .trim()
                    .toLowerCase()
        },

        delivery: {
            method:
                String(metadata.deliveryMethod || '').trim(),

            address:
                String(metadata.deliveryAddress || '').trim(),

            city:
                String(metadata.deliveryCity || '').trim(),

            price:
                Number(deliveryPrice.toFixed(2))
        },

        promoCode:
            normalizePromoCode(metadata.promoCode),

        comment:
            'Исторический заказ RTN.PRO, импортирован из YooKassa после подключения Bitrix24'
    };
}

async function getBitrixCatalogContext() {
    if (bitrixCatalogContextPromise) {
        return bitrixCatalogContextPromise;
    }

    bitrixCatalogContextPromise = (async () => {
        const catalogsResult = await bitrixCall(
            'catalog.catalog.list',
            {
                select: ['id', 'iblockId', 'name', 'productIblockId'],
                order: { id: 'asc' }
            }
        );

        const catalogs =
            catalogsResult?.catalogs ||
            (Array.isArray(catalogsResult) ? catalogsResult : []);

        if (!catalogs.length) {
            throw new Error('Bitrix24 не вернул торговый каталог');
        }

        let catalog = null;

        if (BITRIX_CATALOG_IBLOCK_ID > 0) {
            catalog = catalogs.find(
                item => Number(item.iblockId) === BITRIX_CATALOG_IBLOCK_ID
            );
        }

        if (!catalog) {
            catalog =
                catalogs.find(item => !Number(item.productIblockId || 0)) ||
                catalogs[0];
        }

        const iblockId = Number(catalog.iblockId);

        if (!iblockId) {
            throw new Error('Не удалось определить iblockId каталога Bitrix24');
        }

        const priceTypesResult = await bitrixCall(
            'catalog.priceType.list',
            {
                select: ['id', 'name', 'base'],
                order: { id: 'asc' }
            }
        );

        const priceTypes =
            priceTypesResult?.priceTypes ||
            (Array.isArray(priceTypesResult) ? priceTypesResult : []);

        if (!priceTypes.length) {
            throw new Error('В Bitrix24 не найден тип цены');
        }

        const priceType =
            priceTypes.find(item => item.base === 'Y') ||
            priceTypes[0];

        return {
            iblockId,
            catalogGroupId: Number(priceType.id),
            catalogName: catalog.name || '',
            priceTypeName: priceType.name || ''
        };
    })().catch(error => {
        bitrixCatalogContextPromise = null;
        throw error;
    });

    return bitrixCatalogContextPromise;
}

async function findBitrixCatalogProductByExternalId(externalId, iblockId) {
    const result = await bitrixCall(
        'catalog.product.list',
        {
            select: ['id', 'iblockId', 'name', 'xmlId'],
            filter: {
                iblockId,
                xmlId: productXmlId(externalId)
            },
            order: { id: 'asc' },
            start: 0
        }
    );

    const products = result?.products || [];
    return products[0] || null;
}

async function upsertBitrixProductPrice({ productId, catalogGroupId, price }) {
    const result = await bitrixCall(
        'catalog.price.list',
        {
            select: ['id', 'productId', 'catalogGroupId', 'price', 'currency'],
            filter: {
                productId,
                catalogGroupId
            },
            order: { id: 'asc' }
        }
    );

    const prices = result?.prices || [];
    const existing = prices[0];

    const fields = {
        productId,
        catalogGroupId,
        price: Number(price),
        currency: 'RUB'
    };

    if (existing?.id) {
        await bitrixCall(
            'catalog.price.update',
            {
                id: Number(existing.id),
                fields
            }
        );
        return Number(existing.id);
    }

    const added = await bitrixCall(
        'catalog.price.add',
        { fields }
    );

    return Number(added?.price?.id || added?.id || 0);
}

async function ensureBitrixCatalogProduct(rtnProduct) {
    if (!rtnProduct) return null;

    const cachedId = bitrixProductIdCache.get(rtnProduct.externalId);
    if (cachedId) return cachedId;

    const { iblockId, catalogGroupId } =
        await getBitrixCatalogContext();

    const existing =
        await findBitrixCatalogProductByExternalId(
            rtnProduct.externalId,
            iblockId
        );

    let productId = existing?.id ? Number(existing.id) : 0;

    const fields = {
        name: productDisplayName(rtnProduct),
        active: 'Y',
        code: productCode(rtnProduct.externalId),
        xmlId: productXmlId(rtnProduct.externalId),
        canBuyZero: 'Y',
        detailText:
            `Товар интернет-магазина RTN.PRO. ${rtnProduct.name}, вариант: ${rtnProduct.flavor}.`,
        detailTextType: 'text'
    };

    if (productId) {
        await bitrixCall(
            'catalog.product.update',
            {
                id: productId,
                fields
            }
        );
    } else {
        const added = await bitrixCall(
            'catalog.product.add',
            {
                fields: {
                    iblockId,
                    ...fields
                }
            }
        );

        productId = Number(
            added?.element?.id ||
            added?.product?.id ||
            0
        );

        if (!productId) {
            throw new Error(
                `Bitrix24 не вернул ID товара ${rtnProduct.externalId}`
            );
        }
    }

    await upsertBitrixProductPrice({
        productId,
        catalogGroupId,
        price: rtnProduct.price
    });

    bitrixProductIdCache.set(rtnProduct.externalId, productId);
    return productId;
}

async function syncAllRtnProductsToBitrix() {
    if (!isBitrixConfigured()) {
        return { createdOrUpdated: 0, failed: 0 };
    }

    if (bitrixStartupSyncPromise) {
        return bitrixStartupSyncPromise;
    }

    bitrixStartupSyncPromise = (async () => {
        const context = await getBitrixCatalogContext();

        console.log(
            `Bitrix24 catalog sync: iblock=${context.iblockId}, priceType=${context.catalogGroupId}`
        );

        let createdOrUpdated = 0;
        let failed = 0;

        for (const product of RTN_PRODUCTS) {
            try {
                await ensureBitrixCatalogProduct(product);
                createdOrUpdated += 1;
            } catch (error) {
                failed += 1;
                console.error(
                    `Bitrix24 product sync failed [${product.externalId}]:`,
                    error.response?.data || error.message
                );
            }

            // Не перегружаем Bitrix серией запросов подряд.
            await sleep(250);
        }

        console.log(
            `Bitrix24 product sync finished: ${createdOrUpdated} ok, ${failed} failed`
        );

        return { createdOrUpdated, failed };
    })().finally(() => {
        bitrixStartupSyncPromise = null;
    });

    return bitrixStartupSyncPromise;
}


const BITRIX_PROMO_FIELDS = {
    dealPromo: 'UF_CRM_RTN_PROMO_CODE',
    dealAmbassador: 'UF_CRM_RTN_AMBASSADOR',
    contactPromoHistory: 'UF_CRM_RTN_PROMO_HISTORY',
    contactAmbassadorHistory: 'UF_CRM_RTN_AMBASSADOR_HISTORY',
    memberStatus: 'UF_CRM_RTN_MEMBER_STATUS',
    personalPromo: 'UF_CRM_RTN_PERSONAL_PROMO',
    dealReferralReward: 'UF_CRM_RTN_REFERRAL_REWARD'
};

const BITRIX_ORDER_FIELDS = {
    orderNumber: 'UF_CRM_RTN_ORDER_NUMBER',
    amountBeforeDiscount: 'UF_CRM_RTN_AMOUNT_BEFORE_DISCOUNT',
    discountAmount: 'UF_CRM_RTN_DISCOUNT_AMOUNT',
    deliveryType: 'UF_CRM_RTN_DELIVERY_TYPE',
    deliveryAddress: 'UF_CRM_RTN_DELIVERY_ADDRESS',
    deliveryCost: 'UF_CRM_RTN_DELIVERY_COST',
    clientComment: 'UF_CRM_RTN_CLIENT_COMMENT',
    paymentStatus: 'UF_CRM_RTN_PAYMENT_STATUS',
    onecExportedAt: 'UF_CRM_RTN_1C_EXPORTED_AT',
    onecPaymentSyncedAt: 'UF_CRM_RTN_1C_PAYMENT_SYNCED_AT',
    onecPaymentDocumentSyncedAt: 'UF_CRM_RTN_1C_PAYMENT_DOC_SYNCED_AT',
    onecReceiptSyncedAt: 'UF_CRM_RTN_1C_RECEIPT_SYNCED_AT',
    onecStatus: 'UF_CRM_RTN_1C_STATUS'
};

const RTN_DELIVERY_TYPES = [
    'ПВЗ',
    'КУРЬЕР',
    'САМОВЫВОЗ'
];

const RTN_PAYMENT_STATUSES = [
    'Ожидает оплаты',
    'Оплачен'
];

const RTN_MEMBER_STATUSES = [
    'BRONZE',
    'SILVER',
    'GOLD',
    'AMBASSADOR',
    'BOSS'
];

const RTN_PROMO_AMBASSADORS = {
    RHINO: 'Роман Халиулин — Носорог',
    BIGGY: 'Вячеслав Коростелев — Бегемот',
    BATR: 'Александр Батраков — Сибирский Медведь',
    DOC: 'Богдан Душин — Доктор',
    VEPR: 'Протокол Вепрь',
    SJ10: 'Протокол SJ'
};

const RTN_KNOWN_PROMO_CODES = [
    'RTN2026', 'RHINO', 'BIGGY', 'BATR', 'DOC',
    'TOPLIVO10', 'LION', 'PANTERA', 'VEPR', 'SJ10',
    'TRUVOR828', 'PANDA', 'MOON10', 'OVS', 'ZAVARKA10'
];

const RTN_GOAL_BUNDLE_IDS =
    new Set([
        'weight-loss',
        'mass-gain'
    ]);

function calculateAuthoritativeCheckoutPricing({
    items,
    delivery,
    promoCode,
    referralDiscountRate = 0,
    promoDiscountRate = 0,
    rcDiscount = 0
}) {
    const goodsSubtotal =
        (Array.isArray(items) ? items : [])
            .reduce(
                (sum, item) =>
                    sum +
                    Math.max(
                        0,
                        Number(item?.price || 0)
                    ) *
                    Math.max(
                        1,
                        Number(item?.quantity || 1)
                    ),
                0
            );

    const normalizedPromo =
        normalizePromoCode(
            promoCode
        );

    const staticPromoRate = Number(promoDiscountRate || 0);

    const bundleRate =
        (Array.isArray(items) ? items : [])
            .some(item =>
                RTN_GOAL_BUNDLE_IDS.has(
                    String(
                        item?.goalId ||
                        ''
                    ).trim()
                )
            )
                ? 0.05
                : 0;

    const effectiveDiscountRate =
        Math.min(
            1,
            Math.max(
                0,
                staticPromoRate,
                Number(
                    referralDiscountRate ||
                    0
                ),
                bundleRate
            )
        );

    const percentageDiscount =
        Math.round(
            goodsSubtotal *
            effectiveDiscountRate
        );

    const goodsAfterDiscount =
        Math.max(
            0,
            goodsSubtotal -
            percentageDiscount
        );

    const rcDiscountMax =
        Math.round(
            goodsAfterDiscount *
            0.30
        );

    const normalizedRcDiscount =
        Math.max(
            0,
            Math.round(
                Number(
                    rcDiscount ||
                    0
                )
            )
        );

    if (
        normalizedRcDiscount >
        rcDiscountMax
    ) {
        const error =
            new Error(
                'Скидка RhinoCoins превышает допустимые 30%'
            );

        error.code =
            'RC_DISCOUNT_TOO_HIGH';

        error.rcDiscountMax =
            rcDiscountMax;

        throw error;
    }

    const goodsPayable =
        Math.max(
            0,
            goodsAfterDiscount -
            normalizedRcDiscount
        );

    const deliveryPrice =
        Math.max(
            0,
            Number(
                delivery?.price ||
                0
            )
        );

    const total =
        Number(
            (
                goodsPayable +
                deliveryPrice
            ).toFixed(2)
        );

    return {
        goodsSubtotal:
            Number(
                goodsSubtotal.toFixed(2)
            ),
        promoCode:
            normalizedPromo,
        staticPromoRate,
        referralDiscountRate:
            Number(
                referralDiscountRate ||
                0
            ),
        bundleRate,
        effectiveDiscountRate,
        percentageDiscount,
        goodsAfterDiscount:
            Number(
                goodsAfterDiscount.toFixed(2)
            ),
        rcDiscount:
            normalizedRcDiscount,
        rcDiscountMax,
        goodsPayable:
            Number(
                goodsPayable.toFixed(2)
            ),
        deliveryPrice:
            Number(
                deliveryPrice.toFixed(2)
            ),
        total
    };
}

const bitrixEnumOptionPromises = new Map();
const bitrixEnumOptionIdCache = new Map();
let bitrixPromoFieldsBootstrapPromise = null;
let bitrixPromoFieldsReady = false;
let bitrixOrderFieldsBootstrapPromise = null;
let bitrixOrderFieldsReady = false;

function getPublicOrderNumber(orderId) {
    const raw =
        String(orderId || '').trim();

    const timestampPart =
        raw.split('-')[0];

    let timestamp =
        Number(timestampPart);

    if (
        !Number.isFinite(timestamp) ||
        timestamp < 1000000000000
    ) {
        timestamp = Date.now();
    }

    // Москва в 2026 году = UTC+3 без перехода на летнее время.
    const moscowDate =
        new Date(
            timestamp +
            3 * 60 * 60 * 1000
        );

    const pad = value =>
        String(value).padStart(2, '0');

    const day =
        pad(moscowDate.getUTCDate());

    const month =
        pad(moscowDate.getUTCMonth() + 1);

    const year =
        String(
            moscowDate.getUTCFullYear()
        );

    const hour =
        pad(moscowDate.getUTCHours());

    const minute =
        pad(moscowDate.getUTCMinutes());

    return `${day}${month}${year}${hour}${minute}`;
}

function getOrderFinancials({
    items,
    delivery,
    amount
}) {
    const goodsBeforeDiscount =
        (Array.isArray(items) ? items : [])
            .reduce(
                (sum, item) =>
                    sum +
                    Number(item?.price || 0) *
                    Math.max(
                        1,
                        Number(item?.quantity || 1)
                    ),
                0
            );

    const deliveryCost =
        Math.max(
            0,
            Number(delivery?.price || 0)
        );

    const amountBeforeDiscount =
        goodsBeforeDiscount +
        deliveryCost;

    const finalAmount =
        Math.max(
            0,
            Number(amount || 0)
        );

    const discountAmount =
        Math.max(
            0,
            amountBeforeDiscount -
            finalAmount
        );

    return {
        goodsBeforeDiscount,
        deliveryCost,
        amountBeforeDiscount,
        finalAmount,
        discountAmount
    };
}

function normalizeDeliveryType(delivery) {
    const method =
        String(
            delivery?.method || ''
        )
            .trim()
            .toUpperCase();

    if (
        method.includes('САМОВЫВОЗ') ||
        method.includes('SELF PICKUP') ||
        method.includes('SELF_PICKUP')
    ) {
        return 'САМОВЫВОЗ';
    }

    if (
        method.includes('КУРЬЕР') ||
        method.includes('COURIER')
    ) {
        return 'КУРЬЕР';
    }

    if (
        method.includes('ПВЗ') ||
        method.includes('PICKUP') ||
        method.includes('СДЭК')
    ) {
        return 'ПВЗ';
    }

    return '';
}

function normalizePromoCode(value) {
    return String(value || '')
        .trim()
        .toUpperCase();
}

function getPromoAmbassador(promoCode) {
    return RTN_PROMO_AMBASSADORS[
        normalizePromoCode(promoCode)
    ] || '';
}

function makeEnumXmlId(prefix, value) {
    const hex = Buffer
        .from(String(value || ''), 'utf8')
        .toString('hex')
        .slice(0, 60);

    return `${prefix}_${hex}`;
}

function getUserFieldApi(entity, action) {
    if (!['deal', 'contact'].includes(entity)) {
        throw new Error(`Unsupported CRM entity: ${entity}`);
    }

    return `crm.${entity}.userfield.${action}`;
}

async function getBitrixUserField(entity, fieldName) {
    const result = await bitrixCall(
        getUserFieldApi(entity, 'list'),
        {
            filter: {
                FIELD_NAME: fieldName
            }
        }
    );

    return Array.isArray(result)
        ? (result[0] || null)
        : null;
}


async function ensureBitrixSimpleField({
    entity,
    fieldName,
    label,
    userTypeId = 'string',
    multiple = false,
    sort = 3000,
    settings = {}
}) {
    let field =
        await getBitrixUserField(
            entity,
            fieldName
        );

    if (!field) {
        await bitrixCall(
            getUserFieldApi(entity, 'add'),
            {
                fields: {
                    FIELD_NAME:
                        fieldName,

                    USER_TYPE_ID:
                        userTypeId,

                    MULTIPLE:
                        multiple ? 'Y' : 'N',

                    MANDATORY:
                        'N',

                    SHOW_FILTER:
                        'Y',

                    SHOW_IN_LIST:
                        'Y',

                    EDIT_IN_LIST:
                        'Y',

                    EDIT_FORM_LABEL: {
                        ru: label,
                        en: label
                    },

                    LIST_COLUMN_LABEL: {
                        ru: label,
                        en: label
                    },

                    LIST_FILTER_LABEL: {
                        ru: label,
                        en: label
                    },

                    SETTINGS:
                        settings,

                    SORT:
                        sort
                }
            }
        );

        field =
            await getBitrixUserField(
                entity,
                fieldName
            );
    }

    if (!field) {
        throw new Error(
            `Не удалось создать/получить поле ${fieldName}`
        );
    }

    return field;
}

async function ensureBitrixEnumerationField({
    entity,
    fieldName,
    label,
    multiple,
    initialValues = [],
    sort = 3000
}) {
    let field =
        await getBitrixUserField(
            entity,
            fieldName
        );

    if (!field) {
        await bitrixCall(
            getUserFieldApi(entity, 'add'),
            {
                fields: {
                    FIELD_NAME:
                        fieldName,

                    USER_TYPE_ID:
                        'enumeration',

                    MULTIPLE:
                        multiple ? 'Y' : 'N',

                    MANDATORY:
                        'N',

                    SHOW_FILTER:
                        'Y',

                    EDIT_FORM_LABEL: {
                        ru: label,
                        en: label
                    },

                    LIST_FILTER_LABEL: {
                        ru: label,
                        en: label
                    },

                    LIST: initialValues.map(
                        (value, index) => ({
                            VALUE:
                                value,

                            XML_ID:
                                makeEnumXmlId(
                                    `RTN_${fieldName}`,
                                    value
                                ),

                            SORT:
                                (index + 1) * 100
                        })
                    ),

                    SETTINGS: {
                        DISPLAY:
                            'UI',

                        LIST_HEIGHT:
                            Math.max(
                                5,
                                initialValues.length
                            )
                    },

                    SORT:
                        sort
                }
            }
        );

        field =
            await getBitrixUserField(
                entity,
                fieldName
            );
    }

    if (!field) {
        throw new Error(
            `Не удалось создать/получить поле ${fieldName}`
        );
    }

    return field;
}

async function ensureBitrixEnumOption({
    entity,
    fieldName,
    value,
    xmlPrefix = 'RTN_ENUM'
}) {
    const normalizedValue =
        String(value || '').trim();

    if (!normalizedValue) {
        return null;
    }

    const cacheKey =
        `${entity}:${fieldName}:${normalizedValue.toUpperCase()}`;

    if (bitrixEnumOptionIdCache.has(cacheKey)) {
        return bitrixEnumOptionIdCache.get(cacheKey);
    }

    if (bitrixEnumOptionPromises.has(cacheKey)) {
        return bitrixEnumOptionPromises.get(cacheKey);
    }

    const promise = (async () => {
        let field =
            await getBitrixUserField(
                entity,
                fieldName
            );

        if (!field) {
            throw new Error(
                `Поле ${fieldName} ещё не создано`
            );
        }

        const findOption = currentField =>
            (Array.isArray(currentField?.LIST)
                ? currentField.LIST
                : []
            ).find(
                item =>
                    String(item?.VALUE || '')
                        .trim()
                        .toUpperCase() ===
                    normalizedValue.toUpperCase()
            );

        let option = findOption(field);

        if (option?.ID) {
            const optionId =
                Number(option.ID);

            bitrixEnumOptionIdCache.set(
                cacheKey,
                optionId
            );

            return optionId;
        }

        await bitrixCall(
            getUserFieldApi(entity, 'update'),
            {
                id: Number(field.ID),
                fields: {
                    LIST: [
                        {
                            VALUE: normalizedValue,
                            XML_ID:
                                makeEnumXmlId(
                                    xmlPrefix,
                                    normalizedValue
                                )
                        }
                    ]
                }
            }
        );

        field =
            await getBitrixUserField(
                entity,
                fieldName
            );

        option = findOption(field);

        if (!option?.ID) {
            throw new Error(
                `Bitrix24 не вернул ID значения "${normalizedValue}" для ${fieldName}`
            );
        }

        const optionId =
            Number(option.ID);

        bitrixEnumOptionIdCache.set(
            cacheKey,
            optionId
        );

        return optionId;
    })().finally(() => {
        bitrixEnumOptionPromises.delete(cacheKey);
    });

    bitrixEnumOptionPromises.set(
        cacheKey,
        promise
    );

    return promise;
}

async function ensureBitrixEnumOptionsBatch({
    entity,
    fieldName,
    values,
    xmlPrefix
}) {
    let field =
        await getBitrixUserField(
            entity,
            fieldName
        );

    if (!field) {
        throw new Error(
            `Поле ${fieldName} ещё не создано`
        );
    }

    const list =
        Array.isArray(field.LIST)
            ? field.LIST
            : [];

    const existing =
        new Map(
            list.map(item => [
                String(item?.VALUE || '')
                    .trim()
                    .toUpperCase(),
                Number(item?.ID || 0)
            ])
        );

    const uniqueValues =
        Array.from(
            new Set(
                (values || [])
                    .map(value =>
                        String(value || '').trim()
                    )
                    .filter(Boolean)
            )
        );

    const missing =
        uniqueValues.filter(
            value =>
                !existing.has(
                    value.toUpperCase()
                )
        );

    if (missing.length) {
        await bitrixCall(
            getUserFieldApi(entity, 'update'),
            {
                id: Number(field.ID),
                fields: {
                    LIST: missing.map(
                        value => ({
                            VALUE: value,
                            XML_ID:
                                makeEnumXmlId(
                                    xmlPrefix,
                                    value
                                )
                        })
                    )
                }
            }
        );

        field =
            await getBitrixUserField(
                entity,
                fieldName
            );
    }

    for (const item of (field.LIST || [])) {
        const value =
            String(item?.VALUE || '')
                .trim();

        const id =
            Number(item?.ID || 0);

        if (!value || !id) continue;

        bitrixEnumOptionIdCache.set(
            `${entity}:${fieldName}:${value.toUpperCase()}`,
            id
        );
    }

    return field;
}

async function syncPromoFieldsToBitrix() {
    if (!isBitrixConfigured()) {
        return false;
    }

    if (bitrixPromoFieldsReady) {
        return true;
    }

    if (bitrixPromoFieldsBootstrapPromise) {
        return bitrixPromoFieldsBootstrapPromise;
    }

    bitrixPromoFieldsBootstrapPromise =
        (async () => {
            const knownAmbassadors =
                Array.from(
                    new Set(
                        Object.values(
                            RTN_PROMO_AMBASSADORS
                        )
                    )
                );

            await ensureBitrixEnumerationField({
                entity: 'deal',
                fieldName: BITRIX_PROMO_FIELDS.dealPromo,
                label: 'Промокод RTN',
                multiple: false,
                initialValues: RTN_KNOWN_PROMO_CODES,
                sort: 3100
            });

            await ensureBitrixEnumerationField({
                entity: 'deal',
                fieldName: BITRIX_PROMO_FIELDS.dealAmbassador,
                label: 'Амбассадор RTN',
                multiple: false,
                initialValues: knownAmbassadors,
                sort: 3110
            });

            await ensureBitrixEnumerationField({
                entity: 'contact',
                fieldName: BITRIX_PROMO_FIELDS.contactPromoHistory,
                label: 'Промокоды RTN (история)',
                multiple: true,
                initialValues: RTN_KNOWN_PROMO_CODES,
                sort: 3100
            });

            await ensureBitrixEnumerationField({
                entity: 'contact',
                fieldName: BITRIX_PROMO_FIELDS.contactAmbassadorHistory,
                label: 'Амбассадоры RTN (история)',
                multiple: true,
                initialValues: knownAmbassadors,
                sort: 3110
            });

            await ensureBitrixEnumerationField({
                entity: 'contact',
                fieldName: BITRIX_PROMO_FIELDS.memberStatus,
                label: 'Статус RTN',
                multiple: true,
                initialValues: RTN_MEMBER_STATUSES,
                sort: 3120
            });

            const personalPromoField =
                await ensureBitrixSimpleField({
                    entity: 'contact',
                    fieldName: BITRIX_PROMO_FIELDS.personalPromo,
                    label: 'Персональный промокод',
                    userTypeId: 'string',
                    sort: 3125
                });

            if (personalPromoField?.ID) {
                await bitrixCall(
                    'crm.contact.userfield.update',
                    {
                        id: Number(personalPromoField.ID),
                        fields: {
                            SHOW_FILTER: 'Y',
                            SHOW_IN_LIST: 'Y',
                            EDIT_IN_LIST: 'Y',
                            EDIT_FORM_LABEL: {
                                ru: 'Персональный промокод',
                                en: 'Personal promo code'
                            },
                            LIST_COLUMN_LABEL: {
                                ru: 'Персональный промокод',
                                en: 'Personal promo code'
                            },
                            LIST_FILTER_LABEL: {
                                ru: 'Персональный промокод',
                                en: 'Personal promo code'
                            }
                        }
                    }
                );
            }

            await ensureBitrixSimpleField({
                entity: 'deal',
                fieldName: BITRIX_PROMO_FIELDS.dealReferralReward,
                label: 'Реферальная награда RTN',
                userTypeId: 'string',
                sort: 3130
            });

            // Проверяем варианты списков пакетно, а не десятками REST-запросов.
            await ensureBitrixEnumOptionsBatch({
                entity: 'deal',
                fieldName: BITRIX_PROMO_FIELDS.dealPromo,
                values: RTN_KNOWN_PROMO_CODES,
                xmlPrefix: 'RTN_PROMO_DEAL'
            });

            await ensureBitrixEnumOptionsBatch({
                entity: 'contact',
                fieldName: BITRIX_PROMO_FIELDS.contactPromoHistory,
                values: RTN_KNOWN_PROMO_CODES,
                xmlPrefix: 'RTN_PROMO_CONTACT'
            });

            await ensureBitrixEnumOptionsBatch({
                entity: 'deal',
                fieldName: BITRIX_PROMO_FIELDS.dealAmbassador,
                values: knownAmbassadors,
                xmlPrefix: 'RTN_AMB_DEAL'
            });

            await ensureBitrixEnumOptionsBatch({
                entity: 'contact',
                fieldName: BITRIX_PROMO_FIELDS.contactAmbassadorHistory,
                values: knownAmbassadors,
                xmlPrefix: 'RTN_AMB_CONTACT'
            });

            await ensureBitrixEnumOptionsBatch({
                entity: 'contact',
                fieldName: BITRIX_PROMO_FIELDS.memberStatus,
                values: RTN_MEMBER_STATUSES,
                xmlPrefix: 'RTN_MEMBER_STATUS'
            });

            bitrixPromoFieldsReady = true;

            console.log(
                'Bitrix24 promo fields sync finished'
            );

            return true;
        })().catch(error => {
            bitrixPromoFieldsReady = false;
            throw error;
        }).finally(() => {
            bitrixPromoFieldsBootstrapPromise = null;
        });

    return bitrixPromoFieldsBootstrapPromise;
}


async function syncOrderFieldsToBitrix() {
    if (!isBitrixConfigured()) {
        return false;
    }

    if (bitrixOrderFieldsReady) {
        return true;
    }

    if (bitrixOrderFieldsBootstrapPromise) {
        return bitrixOrderFieldsBootstrapPromise;
    }

    bitrixOrderFieldsBootstrapPromise =
        (async () => {
            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.orderNumber,

                label:
                    'Номер заказа RTN',

                userTypeId:
                    'string',

                sort:
                    3200
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.amountBeforeDiscount,

                label:
                    'Сумма до скидки',

                userTypeId:
                    'double',

                sort:
                    3210
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.discountAmount,

                label:
                    'Скидка',

                userTypeId:
                    'double',

                sort:
                    3220
            });

            await ensureBitrixEnumerationField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.deliveryType,

                label:
                    'Тип доставки',

                multiple:
                    false,

                initialValues:
                    RTN_DELIVERY_TYPES,

                sort:
                    3230
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.deliveryAddress,

                label:
                    'Адрес доставки / ПВЗ',

                userTypeId:
                    'string',

                sort:
                    3240,

                settings: {
                    ROWS:
                        3
                }
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.deliveryCost,

                label:
                    'Стоимость доставки',

                userTypeId:
                    'double',

                sort:
                    3250
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.clientComment,

                label:
                    'Комментарий клиента',

                userTypeId:
                    'string',

                sort:
                    3260,

                settings: {
                    ROWS:
                        4
                }
            });

            await ensureBitrixEnumerationField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.paymentStatus,

                label:
                    'Статус оплаты',

                multiple:
                    false,

                initialValues:
                    RTN_PAYMENT_STATUSES,

                sort:
                    3270
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.onecExportedAt,

                label:
                    'Выгружен в 1С',

                userTypeId:
                    'string',

                sort:
                    3280
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.onecPaymentSyncedAt,

                label:
                    'Эквайринговая операция ЮKassa выгружена в 1С',

                userTypeId:
                    'string',

                sort:
                    3283
            });
            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.onecReceiptSyncedAt,

                label:
                    'Чек ЮKassa выгружен в 1С',

                userTypeId:
                    'string',

                sort:
                    3285
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.onecPaymentDocumentSyncedAt,

                label:
                    'Эквайринговая операция выгружена в 1С',

                userTypeId:
                    'string',

                sort:
                    3287
            });

            await ensureBitrixSimpleField({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.onecStatus,

                label:
                    'Статус 1С',

                userTypeId:
                    'string',

                sort:
                    3290
            });

            await ensureBitrixEnumOptionsBatch({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.deliveryType,

                values:
                    RTN_DELIVERY_TYPES,

                xmlPrefix:
                    'RTN_DELIVERY_TYPE'
            });

            await ensureBitrixEnumOptionsBatch({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.paymentStatus,

                values:
                    RTN_PAYMENT_STATUSES,

                xmlPrefix:
                    'RTN_PAYMENT_STATUS'
            });

            bitrixOrderFieldsReady = true;

            console.log(
                'Bitrix24 order fields sync finished'
            );

            return true;
        })().catch(error => {
            bitrixOrderFieldsReady = false;
            throw error;
        }).finally(() => {
            bitrixOrderFieldsBootstrapPromise =
                null;
        });

    return bitrixOrderFieldsBootstrapPromise;
}

async function applyOrderFieldsToBitrixDeal({
    dealId,
    orderId,
    amount,
    items,
    delivery,
    comment
}) {
    if (!dealId) {
        return;
    }

    await syncOrderFieldsToBitrix();

    const financials =
        getOrderFinancials({
            items,
            delivery,
            amount
        });

    const deliveryType =
        normalizeDeliveryType(
            delivery
        );

    const deliveryTypeId =
        deliveryType
            ? await ensureBitrixEnumOption({
                entity:
                    'deal',

                fieldName:
                    BITRIX_ORDER_FIELDS.deliveryType,

                value:
                    deliveryType,

                xmlPrefix:
                    'RTN_DELIVERY_TYPE'
            })
            : null;

    const paymentStatusId =
        await ensureBitrixEnumOption({
            entity:
                'deal',

            fieldName:
                BITRIX_ORDER_FIELDS.paymentStatus,

            value:
                'Ожидает оплаты',

            xmlPrefix:
                'RTN_PAYMENT_STATUS'
        });

    const fields = {
        TITLE:
            `RTN.PRO заказ #${getPublicOrderNumber(orderId)}`,

        COMMENTS:
            buildBitrixDealComment({
                items
            }),

        OPPORTUNITY:
            financials.finalAmount,

        IS_MANUAL_OPPORTUNITY:
            'Y',

        [BITRIX_ORDER_FIELDS.orderNumber]:
            getPublicOrderNumber(orderId),

        [BITRIX_ORDER_FIELDS.amountBeforeDiscount]:
            financials.amountBeforeDiscount,

        [BITRIX_ORDER_FIELDS.discountAmount]:
            financials.discountAmount,

        [BITRIX_ORDER_FIELDS.deliveryAddress]:
            String(
                delivery?.address || ''
            ).trim(),

        [BITRIX_ORDER_FIELDS.deliveryCost]:
            financials.deliveryCost,

        [BITRIX_ORDER_FIELDS.clientComment]:
            String(
                comment || ''
            ).trim()
    };

    if (deliveryTypeId) {
        fields[
            BITRIX_ORDER_FIELDS.deliveryType
        ] = Number(deliveryTypeId);
    }

    if (paymentStatusId) {
        fields[
            BITRIX_ORDER_FIELDS.paymentStatus
        ] = Number(paymentStatusId);
    }

    await bitrixCall(
        'crm.deal.update',
        {
            id:
                Number(dealId),

            fields
        }
    );
}

async function markBitrixPaymentStatus(
    dealId,
    status
) {
    if (!dealId || !status) {
        return;
    }

    await syncOrderFieldsToBitrix();

    const statusId =
        await ensureBitrixEnumOption({
            entity:
                'deal',

            fieldName:
                BITRIX_ORDER_FIELDS.paymentStatus,

            value:
                status,

            xmlPrefix:
                'RTN_PAYMENT_STATUS'
        });

    if (!statusId) {
        return;
    }

    await bitrixCall(
        'crm.deal.update',
        {
            id:
                Number(dealId),

            fields: {
                [BITRIX_ORDER_FIELDS.paymentStatus]:
                    Number(statusId)
            }
        }
    );
}

function toNumericIdArray(value) {
    const source =
        Array.isArray(value)
            ? value
            : (
                value === null ||
                value === undefined ||
                value === ''
                    ? []
                    : [value]
            );

    return Array.from(
        new Set(
            source
                .map(item => Number(item))
                .filter(
                    item =>
                        Number.isFinite(item) &&
                        item > 0
                )
        )
    );
}

async function applyPromoToBitrixContact(
    contactId,
    promoCode
) {
    const normalizedPromo =
        normalizePromoCode(promoCode);

    if (!contactId || !normalizedPromo) {
        return;
    }

    await syncPromoFieldsToBitrix();

    const promoOptionId =
        await ensureBitrixEnumOption({
            entity: 'contact',
            fieldName: BITRIX_PROMO_FIELDS.contactPromoHistory,
            value: normalizedPromo,
            xmlPrefix: 'RTN_PROMO_CONTACT'
        });

    const ambassador =
        getPromoAmbassador(
            normalizedPromo
        );

    const ambassadorOptionId =
        ambassador
            ? await ensureBitrixEnumOption({
                entity: 'contact',
                fieldName: BITRIX_PROMO_FIELDS.contactAmbassadorHistory,
                value: ambassador,
                xmlPrefix: 'RTN_AMB_CONTACT'
            })
            : null;

    const contact =
        await bitrixCall(
            'crm.contact.get',
            {
                id: Number(contactId)
            }
        );

    const currentPromoIds =
        toNumericIdArray(
            contact?.[
                BITRIX_PROMO_FIELDS
                    .contactPromoHistory
            ]
        );

    const currentAmbassadorIds =
        toNumericIdArray(
            contact?.[
                BITRIX_PROMO_FIELDS
                    .contactAmbassadorHistory
            ]
        );

    const fields = {};

    if (promoOptionId) {
        fields[
            BITRIX_PROMO_FIELDS
                .contactPromoHistory
        ] = Array.from(
            new Set([
                ...currentPromoIds,
                Number(promoOptionId)
            ])
        );
    }

    if (ambassadorOptionId) {
        fields[
            BITRIX_PROMO_FIELDS
                .contactAmbassadorHistory
        ] = Array.from(
            new Set([
                ...currentAmbassadorIds,
                Number(ambassadorOptionId)
            ])
        );
    }

    if (Object.keys(fields).length) {
        await bitrixCall(
            'crm.contact.update',
            {
                id: Number(contactId),
                fields
            }
        );
    }
}

async function applyPromoToBitrixDeal(
    dealId,
    promoCode
) {
    const normalizedPromo =
        normalizePromoCode(promoCode);

    if (!dealId || !normalizedPromo) {
        return;
    }

    await syncPromoFieldsToBitrix();

    const promoOptionId =
        await ensureBitrixEnumOption({
            entity: 'deal',
            fieldName: BITRIX_PROMO_FIELDS.dealPromo,
            value: normalizedPromo,
            xmlPrefix: 'RTN_PROMO_DEAL'
        });

    const ambassador =
        getPromoAmbassador(
            normalizedPromo
        );

    const ambassadorOptionId =
        ambassador
            ? await ensureBitrixEnumOption({
                entity: 'deal',
                fieldName: BITRIX_PROMO_FIELDS.dealAmbassador,
                value: ambassador,
                xmlPrefix: 'RTN_AMB_DEAL'
            })
            : null;

    const fields = {};

    if (promoOptionId) {
        fields[
            BITRIX_PROMO_FIELDS.dealPromo
        ] = Number(promoOptionId);
    }

    if (ambassadorOptionId) {
        fields[
            BITRIX_PROMO_FIELDS.dealAmbassador
        ] = Number(ambassadorOptionId);
    }

    if (Object.keys(fields).length) {
        await bitrixCall(
            'crm.deal.update',
            {
                id: Number(dealId),
                fields
            }
        );
    }
}

async function hasPreviousReferralReward(dealId) {
    try {
        const deal = await bitrixCall('crm.deal.get', {
            id: Number(dealId)
        });

        const contactId = Number(
            deal?.CONTACT_ID ||
            deal?.contactId ||
            0
        );

        if (!contactId) return false;

        const deals = await bitrixCall('crm.deal.list', {
            order: {
                DATE_CREATE: 'DESC'
            },
            filter: {
                CONTACT_ID: contactId
            },
            select: [
                'ID',
                BITRIX_PROMO_FIELDS.dealReferralReward
            ],
            start: 0
        });

        return (Array.isArray(deals) ? deals : []).some(item => (
            Number(item.ID || item.id || 0) !== Number(dealId) &&
            Boolean(
                String(
                    item?.[
                        BITRIX_PROMO_FIELDS.dealReferralReward
                    ] || ''
                ).trim()
            )
        ));
    } catch (error) {
        console.error(
            'RTN referral history check error:',
            error.message
        );

        return false;
    }
}

function normalizeBitrixPhone(value) {
    const digits = String(value || '').replace(/\D/g, '');

    if (!digits) return '';

    if (digits.length === 11 && digits.startsWith('8')) {
        return `+7${digits.slice(1)}`;
    }

    if (digits.length === 11 && digits.startsWith('7')) {
        return `+${digits}`;
    }

    if (digits.length === 10) {
        return `+7${digits}`;
    }

    return value || '';
}

async function findBitrixContactId(phone, email) {
    const normalizedPhone = normalizeBitrixPhone(phone);

    if (normalizedPhone) {
        const byPhone = await bitrixCall(
            'crm.duplicate.findbycomm',
            {
                type: 'PHONE',
                values: [normalizedPhone],
                entity_type: 'CONTACT'
            }
        );

        const ids =
            byPhone?.CONTACT ||
            byPhone?.contact ||
            [];

        if (Array.isArray(ids) && ids.length) {
            return Number(ids[0]);
        }
    }

    if (email) {
        const byEmail = await bitrixCall(
            'crm.duplicate.findbycomm',
            {
                type: 'EMAIL',
                values: [email],
                entity_type: 'CONTACT'
            }
        );

        const ids =
            byEmail?.CONTACT ||
            byEmail?.contact ||
            [];

        if (Array.isArray(ids) && ids.length) {
            return Number(ids[0]);
        }
    }

    return null;
}


function splitBitrixCustomerName(value) {
    const parts =
        String(value || '')
            .trim()
            .split(/\s+/)
            .filter(Boolean);

    if (!parts.length) {
        return {};
    }

    if (parts.length === 1) {
        return {
            name:
                parts[0]
        };
    }

    return {
        lastName:
            parts[0],
        name:
            parts[1],
        secondName:
            parts.slice(2).join(' ')
    };
}

function looksLikeBitrixUsername(value) {
    const text =
        String(value || '').trim();

    if (!text) {
        return true;
    }

    if (/^(покупатель|клиент|customer|user)\b/i.test(text)) {
        return true;
    }

    if (
        !/\s/.test(text) &&
        /^[a-z0-9._@-]{4,}$/i.test(text)
    ) {
        return true;
    }

    return false;
}

async function enrichExistingBitrixContact(
    contactId,
    customer = {}
) {
    if (!contactId) {
        return;
    }

    const existing =
        await bitrixCall(
            'crm.contact.get',
            {
                id:
                    Number(contactId)
            }
        );

    const incomingName =
        String(
            customer?.name ||
            ''
        ).trim();

    const parsed =
        splitBitrixCustomerName(
            incomingName
        );

    const fields = {};

    const existingFullName =
        [
            existing?.LAST_NAME,
            existing?.NAME,
            existing?.SECOND_NAME
        ]
            .filter(Boolean)
            .join(' ')
            .trim();

    const existingNameParts =
        existingFullName
            .split(/\s+/)
            .filter(Boolean)
            .length;

    const incomingNameParts =
        incomingName
            .split(/\s+/)
            .filter(Boolean)
            .length;

    if (
        incomingName &&
        (
            looksLikeBitrixUsername(
                existingFullName
            ) ||
            incomingNameParts >
                existingNameParts
        )
    ) {
        if (parsed.name) {
            fields.NAME =
                parsed.name;
        }

        if (parsed.lastName) {
            fields.LAST_NAME =
                parsed.lastName;
        }

        if (parsed.secondName) {
            fields.SECOND_NAME =
                parsed.secondName;
        }
    }

    const normalizeComm =
        value =>
            String(value || '')
                .trim()
                .toLowerCase();

    const currentPhones =
        Array.isArray(
            existing?.PHONE
        )
            ? existing.PHONE
            : [];

    const currentEmails =
        Array.isArray(
            existing?.EMAIL
        )
            ? existing.EMAIL
            : [];

    const incomingPhone =
        normalizeBitrixPhone(
            customer?.phone
        );

    const incomingEmail =
        String(
            customer?.email ||
            ''
        )
            .trim()
            .toLowerCase();

    if (
        incomingPhone &&
        !currentPhones.some(item =>
            normalizeBitrixPhone(
                item?.VALUE
            ) === incomingPhone
        )
    ) {
        fields.PHONE = [
            ...currentPhones.map(item => ({
                ID:
                    item?.ID,
                VALUE:
                    item?.VALUE,
                VALUE_TYPE:
                    item?.VALUE_TYPE ||
                    'MOBILE'
            })),
            {
                VALUE:
                    incomingPhone,
                VALUE_TYPE:
                    'MOBILE'
            }
        ];
    }

    if (
        incomingEmail &&
        !currentEmails.some(item =>
            normalizeComm(
                item?.VALUE
            ) === incomingEmail
        )
    ) {
        fields.EMAIL = [
            ...currentEmails.map(item => ({
                ID:
                    item?.ID,
                VALUE:
                    item?.VALUE,
                VALUE_TYPE:
                    item?.VALUE_TYPE ||
                    'WORK'
            })),
            {
                VALUE:
                    incomingEmail,
                VALUE_TYPE:
                    'WORK'
            }
        ];
    }

    if (Object.keys(fields).length) {
        await bitrixCall(
            'crm.contact.update',
            {
                id:
                    Number(contactId),
                fields
            }
        );
    }
}

async function getOrCreateBitrixContact(customer = {}) {
    const existingId =
        await findBitrixContactId(
            customer.phone,
            customer.email
        );

    if (existingId) {
        try {
            await enrichExistingBitrixContact(
                existingId,
                customer
            );
        } catch (error) {
            console.error(
                'Bitrix24 existing contact enrichment error:',
                error.response?.data ||
                error.message
            );
        }

        return existingId;
    }

    const fm = [];

    const phone =
        normalizeBitrixPhone(customer.phone);

    if (phone) {
        fm.push({
            typeId: 'PHONE',
            valueType: 'MOBILE',
            value: phone
        });
    }

    if (customer.email) {
        fm.push({
            typeId: 'EMAIL',
            valueType: 'WORK',
            value: customer.email
        });
    }

    const result = await bitrixCall(
        'crm.item.add',
        {
            entityTypeId: 3,
            fields: {
                name:
                    customer.name ||
                    'Покупатель RTN.PRO',

                sourceId: 'WEB',

                sourceDescription:
                    'Интернет-магазин RTN.PRO',

                fm
            }
        }
    );

    return Number(result?.item?.id);
}

async function findExistingBitrixDeal(orderId) {
    if (!orderId) return null;

    const result = await bitrixCall(
        'crm.item.list',
        {
            entityTypeId: 2,
            select: ['id'],
            filter: {
                originatorId: 'RTN.PRO',
                originId: String(orderId)
            }
        }
    );

    const item =
        Array.isArray(result?.items)
            ? result.items[0]
            : null;

    return item?.id
        ? Number(item.id)
        : null;
}

function buildBitrixDealComment({
    items
}) {
    const lines = [
        'Состав заказа:'
    ];

    (Array.isArray(items) ? items : [])
        .forEach(
            (item, index) => {
                const quantity =
                    Math.max(
                        1,
                        Number(
                            item?.quantity || 1
                        )
                    );

                const unitPrice =
                    Number(
                        item?.price || 0
                    );

                lines.push(
                    `${index + 1}. ${item?.name || 'Товар'}${item?.flavor ? ` — ${item.flavor}` : ''} × ${quantity} = ${unitPrice.toLocaleString('ru-RU')} ₽/шт. до скидки`
                );
            }
        );

    return lines.join('\n');
}


async function buildBitrixProductRows(
    items,
    delivery,
    finalAmount
) {
    const rows = [];
    const sourceItems =
        Array.isArray(items)
            ? items
            : [];

    const deliveryPrice =
        Math.max(
            0,
            Number(delivery?.price || 0)
        );

    const targetGoodsCents =
        Math.max(
            0,
            Math.round(
                (
                    Number(finalAmount || 0) -
                    deliveryPrice
                ) * 100
            )
        );

    const baseRows =
        sourceItems.map(item => {
            const quantity =
                Math.max(
                    1,
                    Number(item?.quantity || 1)
                );

            const baseUnitPrice =
                Math.max(
                    0,
                    Number(item?.price || 0)
                );

            return {
                item,
                quantity,
                baseUnitPrice,
                baseRowCents:
                    Math.round(
                        baseUnitPrice *
                        quantity *
                        100
                    )
            };
        });

    const baseGoodsCents =
        baseRows.reduce(
            (sum, row) =>
                sum + row.baseRowCents,
            0
        );

    let distributedCents = 0;

    for (let index = 0; index < baseRows.length; index += 1) {
        const {
            item,
            quantity,
            baseUnitPrice,
            baseRowCents
        } = baseRows[index];

        let targetRowCents;

        if (
            index ===
            baseRows.length - 1
        ) {
            targetRowCents =
                Math.max(
                    0,
                    targetGoodsCents -
                    distributedCents
                );
        } else if (
            baseGoodsCents > 0
        ) {
            targetRowCents =
                Math.max(
                    0,
                    Math.floor(
                        targetGoodsCents *
                        baseRowCents /
                        baseGoodsCents
                    )
                );

            distributedCents +=
                targetRowCents;
        } else {
            targetRowCents = 0;
        }

        const discountedUnitPrice =
            quantity > 0
                ? targetRowCents /
                    100 /
                    quantity
                : 0;

        let productId = null;

        try {
            const rtnProduct =
                findRtnProductForOrderItem(item);

            if (rtnProduct) {
                productId =
                    await ensureBitrixCatalogProduct(
                        rtnProduct
                    );
            }
        } catch (error) {
            console.error(
                'Bitrix24 product binding error:',
                error.response?.data ||
                error.message
            );
        }

        const row = {
            // Bitrix трактует price как цену единицы уже с учетом скидки.
            price:
                Number(
                    discountedUnitPrice
                        .toFixed(4)
                ),

            quantity,

            sort:
                (index + 1) * 10
        };

        const discountPerUnit =
            Math.max(
                0,
                baseUnitPrice -
                discountedUnitPrice
            );

        if (discountPerUnit > 0.0001) {
            row.discountTypeId = 1;
            row.discountSum =
                Number(
                    discountPerUnit
                        .toFixed(4)
                );
        }

        if (productId) {
            row.productId = productId;
        } else {
            row.productName =
                `${item?.name || 'Товар'}${item?.flavor ? ` — ${item.flavor}` : ''}`;
        }

        rows.push(row);
    }

    if (deliveryPrice > 0) {
        rows.push({
            productName:
                `Доставка — ${delivery?.method || 'СДЭК'}`,
            price:
                deliveryPrice,
            quantity:
                1,
            sort:
                (rows.length + 1) * 10
        });
    }

    return rows;
}

async function syncOrderToBitrix({
    orderId,
    amount,
    items,
    customer,
    delivery,
    comment,
    promoCode
}) {
    if (!isBitrixConfigured()) {
        console.warn(
            'Bitrix24 integration skipped: BITRIX_WEBHOOK_URL is empty'
        );

        return null;
    }

    const normalizedPromoCode =
        normalizePromoCode(promoCode);

    const contactId =
        await getOrCreateBitrixContact(customer);

    if (contactId && normalizedPromoCode) {
        try {
            await applyPromoToBitrixContact(
                contactId,
                normalizedPromoCode
            );
        } catch (error) {
            console.error(
                'Bitrix24 contact promo attribution error:',
                error.response?.data || error.message
            );
        }
    }

    const existingDealId =
        await findExistingBitrixDeal(orderId);

    if (existingDealId) {
        if (normalizedPromoCode) {
            try {
                await applyPromoToBitrixDeal(
                    existingDealId,
                    normalizedPromoCode
                );
            } catch (error) {
                console.error(
                    'Bitrix24 existing deal promo attribution error:',
                    error.response?.data || error.message
                );
            }
        }

        try {
            await applyOrderFieldsToBitrixDeal({
                dealId:
                    existingDealId,

                orderId,
                amount,
                items,
                delivery,
                comment
            });
        } catch (error) {
            console.error(
                'Bitrix24 existing deal order fields error:',
                error.response?.data ||
                error.message
            );
        }

        try {
            const productRows =
                await buildBitrixProductRows(items, delivery, amount);

            if (productRows.length) {
                await bitrixCall(
                    'crm.item.productrow.set',
                    {
                        ownerType: 'D',
                        ownerId: existingDealId,
                        productRows
                    }
                );

                await bitrixCall(
                    'crm.deal.update',
                    {
                        id: Number(existingDealId),
                        fields: {
                            OPPORTUNITY:
                                Number(amount || 0),
                            IS_MANUAL_OPPORTUNITY:
                                'Y'
                        }
                    }
                );
            }
        } catch (error) {
            console.error(
                'Bitrix24 retry product rows error:',
                error.response?.data || error.message
            );
        }

        return existingDealId;
    }

    const fields = {
        title:
            `RTN.PRO заказ #${getPublicOrderNumber(orderId)}`,

        categoryId:
            BITRIX_CATEGORY_ID,

        opportunity:
            Number(amount || 0),

        currencyId:
            'RUB',

        isManualOpportunity:
            'Y',

        sourceId:
            'WEB',

        sourceDescription:
            'Интернет-магазин RTN.PRO',

        originatorId:
            'RTN.PRO',

        originId:
            String(orderId || Date.now()),

        comments:
            buildBitrixDealComment({
                items
            })
    };

    if (contactId) {
        fields.contactIds = [contactId];
    }

    if (BITRIX_STAGE_NEW) {
        fields.stageId =
            BITRIX_STAGE_NEW;
    }

    if (BITRIX_ASSIGNED_BY_ID > 0) {
        fields.assignedById =
            BITRIX_ASSIGNED_BY_ID;
    }

    const dealResult =
        await bitrixCall(
            'crm.item.add',
            {
                entityTypeId: 2,
                fields
            }
        );

    const dealId =
        Number(dealResult?.item?.id);

    if (!dealId) {
        throw new Error(
            'Bitrix24 не вернул ID сделки'
        );
    }

    if (normalizedPromoCode) {
        try {
            await applyPromoToBitrixDeal(
                dealId,
                normalizedPromoCode
            );
        } catch (error) {
            console.error(
                'Bitrix24 deal promo attribution error:',
                error.response?.data || error.message
            );
        }
    }

    try {
        await applyOrderFieldsToBitrixDeal({
            dealId,
            orderId,
            amount,
            items,
            delivery,
            comment
        });
    } catch (error) {
        console.error(
            'Bitrix24 deal order fields error:',
            error.response?.data ||
            error.message
        );
    }

    const productRows =
        await buildBitrixProductRows(
            items,
            delivery,
            amount
        );

    if (productRows.length) {
        try {
            await bitrixCall(
                'crm.item.productrow.set',
                {
                    ownerType: 'D',
                    ownerId: dealId,
                    productRows
                }
            );

            await bitrixCall(
                'crm.deal.update',
                {
                    id: Number(dealId),
                    fields: {
                        OPPORTUNITY:
                            Number(amount || 0),
                        IS_MANUAL_OPPORTUNITY:
                            'Y'
                    }
                }
            );
        } catch (error) {
            // Сделку не удаляем, даже если товарные позиции не записались.
            console.error(
                'Bitrix24 product rows error:',
                error.message
            );
        }
    }

    return dealId;
}

async function markBitrixPaymentCreated(
    dealId,
    payment
) {
    if (!dealId || !payment) return;

    const confirmationUrl =
        payment?.confirmation
            ?.confirmation_url ||
        '';

    const info = [
        `ЮKassa payment ID: ${payment?.id || '—'}`,
        `Статус ЮKassa: ${payment?.status || '—'}`,
        confirmationUrl
            ? `Ссылка на оплату: ${confirmationUrl}`
            : ''
    ].filter(Boolean).join('\n');

    await bitrixCall(
        'crm.item.update',
        {
            entityTypeId: 2,
            id: dealId,
            fields: {
                additionalInfo: info
            }
        }
    );
}

async function getYooKassaPayment(paymentId) {
    if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) {
        throw new Error('ЮKassa credentials не настроены');
    }

    const response = await axios.get(
        `https://api.yookassa.ru/v3/payments/${encodeURIComponent(paymentId)}`,
        {
            auth: {
                username: YOOKASSA_SHOP_ID,
                password: YOOKASSA_SECRET_KEY
            },
            headers: {
                'Content-Type': 'application/json'
            },
            timeout: 12000
        }
    );

    return response.data;
}

async function moveBitrixDealToPaid({ dealId, payment }) {
    if (!dealId) {
        throw new Error('Не удалось определить сделку Bitrix24');
    }

    const info = [
        `ЮKassa payment ID: ${payment?.id || '—'}`,
        `Статус ЮKassa: ${payment?.status || '—'}`,
        `Оплачен: ${payment?.paid ? 'да' : 'нет'}`,
        `Сумма: ${payment?.amount?.value || '—'} ${payment?.amount?.currency || ''}`.trim()
    ].join('\n');

    const fields = {
        additionalInfo: info
    };

    if (BITRIX_STAGE_PAID) {
        fields.stageId = BITRIX_STAGE_PAID;
    }

    await bitrixCall(
        'crm.item.update',
        {
            entityTypeId: 2,
            id: Number(dealId),
            fields
        }
    );

    try {
        await markBitrixPaymentStatus(
            dealId,
            'Оплачен'
        );
    } catch (error) {
        console.error(
            'Bitrix24 payment status field error:',
            error.response?.data ||
            error.message
        );
    }
}

async function buildPaidOrderPayload(payment) {
    const orderId =
        String(
            payment?.metadata?.orderId ||
            ''
        ).trim();

    const localOrder =
        readOrders().find(order =>
            (
                orderId &&
                String(order?.orderId || '') === orderId
            ) ||
            (
                payment?.id &&
                String(order?.paymentId || '') ===
                    String(payment.id)
            )
        );

    if (
        localOrder &&
        Array.isArray(localOrder.items) &&
        localOrder.items.length
    ) {
        return {
            orderId:
                localOrder.orderId ||
                orderId,

            amount:
                Number(
                    payment?.amount?.value ||
                    localOrder.amount ||
                    0
                ),

            items:
                localOrder.items,

            customer:
                localOrder.customer ||
                {},

            delivery:
                localOrder.delivery ||
                {},

            comment:
                localOrder.comment ||
                '',

            promoCode:
                localOrder.promoCode ||
                normalizePromoCode(
                    payment?.metadata?.promoCode
                )
        };
    }

    const receiptResult =
        await fetchAllYooKassaReceipts();

    const receipt =
        receiptResult.receipts.find(
            candidate =>
                candidate?.type ===
                    'payment' &&
                candidate?.status ===
                    'succeeded' &&
                String(
                    candidate?.payment_id ||
                    ''
                ) ===
                    String(
                        payment?.id ||
                        ''
                    )
        );

    if (!receipt) {
        throw new Error(
            `Не найден успешный чек YooKassa для оплаты ${payment?.id || 'UNKNOWN'}`
        );
    }

    return legacyOrderFromYooKassaReceipt(
        payment,
        receipt
    );
}

async function syncPaidOrderToBitrix(payment) {
    const order =
        await buildPaidOrderPayload(
            payment
        );

    const dealId =
        await syncOrderToBitrix(
            order
        );

    if (!dealId) {
        throw new Error(
            'Bitrix24 не вернул ID сделки для оплаченного заказа'
        );
    }

    await moveBitrixDealToPaid({
        dealId,
        payment
    });

    upsertLocalOrder({
        orderId:
            order.orderId,

        paymentId:
            payment?.id,

        bitrixDealId:
            Number(dealId),

        paymentStatus:
            'succeeded',

        paid:
            true
    });

    return Number(dealId);
}




async function updateBitrixDeliveryOnly({
    dealId,
    type,
    address,
    cost = 0
}) {
    await syncOrderFieldsToBitrix();

    const typeId =
        await ensureBitrixEnumOption({
            entity:
                'deal',
            fieldName:
                BITRIX_ORDER_FIELDS.deliveryType,
            value:
                type,
            xmlPrefix:
                'RTN_DELIVERY_TYPE'
        });

    const fields = {
        [BITRIX_ORDER_FIELDS.deliveryAddress]:
            String(address || '').trim(),
        [BITRIX_ORDER_FIELDS.deliveryCost]:
            Math.max(
                0,
                Number(cost || 0)
            )
    };

    if (typeId) {
        fields[
            BITRIX_ORDER_FIELDS.deliveryType
        ] = Number(typeId);
    }

    await bitrixCall(
        'crm.deal.update',
        {
            id:
                Number(dealId),
            fields
        }
    );
}

async function cdekCreatePrintPdf({
    token,
    kind,
    orderUuid
}) {
    const isBarcode =
        kind === 'barcodes';

    const path =
        isBarcode
            ? 'barcodes'
            : 'orders';

    const payload =
        isBarcode
            ? {
                orders: [
                    {
                        order_uuid:
                            orderUuid
                    }
                ],
                copy_count:
                    1,
                format:
                    'A6',
                lang:
                    'RUS'
            }
            : {
                orders: [
                    {
                        order_uuid:
                            orderUuid
                    }
                ],
                copy_count:
                    1,
                type:
                    'tpl_russia'
            };

    const created =
        await axios.post(
            `${CDEK_API}/print/${path}`,
            payload,
            {
                headers: {
                    Authorization:
                        `Bearer ${token}`,
                    'Content-Type':
                        'application/json'
                },
                timeout:
                    15000
            }
        );

    const createErrors =
        cdekBackfillResponseErrors(
            created.data || {}
        );

    if (createErrors.length) {
        throw new Error(
            `CDEK print ${kind}: ${createErrors.join('; ')}`
        );
    }

    const printUuid =
        created.data?.entity?.uuid;

    if (!printUuid) {
        throw new Error(
            `CDEK print ${kind}: UUID задания не получен`
        );
    }

    for (
        let attempt = 1;
        attempt <= 12;
        attempt += 1
    ) {
        await sleep(
            attempt === 1
                ? 1000
                : 1500
        );

        const status =
            await axios.get(
                `${CDEK_API}/print/${path}/${printUuid}`,
                {
                    headers: {
                        Authorization:
                            `Bearer ${token}`
                    },
                    timeout:
                        10000
                }
            );

        const statusErrors =
            cdekBackfillResponseErrors(
                status.data || {}
            );

        if (statusErrors.length) {
            throw new Error(
                `CDEK print ${kind}: ${statusErrors.join('; ')}`
            );
        }

        const statuses =
            Array.isArray(
                status.data?.entity?.statuses
            )
                ? status.data.entity.statuses
                : [];

        const ready =
            Boolean(
                status.data?.entity?.url
            ) ||
            statuses.some(item =>
                String(
                    item?.code || ''
                ).toUpperCase() ===
                'READY'
            );

        if (!ready) {
            continue;
        }

        const pdf =
            await axios.get(
                `${CDEK_API}/print/${path}/${printUuid}.pdf`,
                {
                    headers: {
                        Authorization:
                            `Bearer ${token}`
                    },
                    responseType:
                        'arraybuffer',
                    timeout:
                        20000
                }
            );

        return {
            printUuid,
            buffer:
                Buffer.from(
                    pdf.data
                )
        };
    }

    throw new Error(
        `CDEK print ${kind}: PDF не сформирован вовремя`
    );
}

async function getCdekPickupPointByCode(
    token,
    code
) {
    if (!code) {
        return null;
    }

    const response =
        await axios.get(
            `${CDEK_API}/deliverypoints`,
            {
                headers: {
                    Authorization:
                        `Bearer ${token}`
                },
                params: {
                    code:
                        String(code)
                },
                timeout:
                    10000
            }
        );

    const points =
        Array.isArray(response.data)
            ? response.data
            : [];

    return points[0] || null;
}

async function addBitrixTimelineComment({
    dealId,
    comment,
    files = []
}) {
    return bitrixCall(
        'crm.timeline.comment.add',
        {
            fields: {
                ENTITY_ID:
                    Number(dealId),
                ENTITY_TYPE:
                    'deal',
                COMMENT:
                    String(comment || ''),
                FILES:
                    files.map(file => [
                        file.name,
                        file.buffer.toString(
                            'base64'
                        )
                    ])
            }
        }
    );
}

async function runBitrixDeliveryFix() {
    if (
        BITRIX_DELIVERY_FIX_MODE !==
        'execute'
    ) {
        return;
    }

    if (!isBitrixConfigured()) {
        throw new Error(
            'BITRIX_WEBHOOK_URL не настроен'
        );
    }

    const bratchikovOrderId =
        '1790067172022-v5swmy';

    const selfPickupOrderId =
        '1790084273315-t0lens';

    const paymentResult =
        await fetchAllYooKassaPayments();

    const byOrderId =
        new Map(
            paymentResult.payments
                .map(payment => [
                    String(
                        payment?.metadata
                            ?.orderId ||
                        ''
                    ).trim(),
                    payment
                ])
                .filter(
                    ([orderId]) =>
                        Boolean(orderId)
                )
        );

    const bratchikovPayment =
        byOrderId.get(
            bratchikovOrderId
        );

    const selfPickupPayment =
        byOrderId.get(
            selfPickupOrderId
        );

    if (!bratchikovPayment) {
        throw new Error(
            'Оплата Братчикова не найдена в YooKassa'
        );
    }

    if (!selfPickupPayment) {
        throw new Error(
            'Оплата самовывоза не найдена в YooKassa'
        );
    }

    const [
        bratchikovDealId,
        selfPickupDealId,
        bratchikovOrder,
        selfPickupOrder
    ] =
        await Promise.all([
            findExistingBitrixDeal(
                bratchikovOrderId
            ),
            findExistingBitrixDeal(
                selfPickupOrderId
            ),
            buildPaidOrderPayload(
                bratchikovPayment
            ),
            buildPaidOrderPayload(
                selfPickupPayment
            )
        ]);

    if (!bratchikovDealId) {
        throw new Error(
            'Сделка Братчикова в Bitrix24 не найдена'
        );
    }

    if (!selfPickupDealId) {
        throw new Error(
            'Сделка самовывоза в Bitrix24 не найдена'
        );
    }

    const token =
        await getCdekToken();

    const cdekOrder =
        await cdekBackfillFindExisting(
            token,
            bratchikovOrderId
        );

    if (!cdekOrder?.uuid) {
        throw new Error(
            'Отправление Братчикова в CDEK не найдено'
        );
    }

    const cdekDetailsResponse =
        await axios.get(
            `${CDEK_API}/orders/${cdekOrder.uuid}`,
            {
                headers: {
                    Authorization:
                        `Bearer ${token}`
                },
                timeout:
                    10000
            }
        );

    const cdekEntity =
        cdekDetailsResponse.data?.entity ||
        cdekOrder;

    const pointCode =
        String(
            cdekEntity?.delivery_point ||
            'SPB288'
        ).trim();

    const point =
        await getCdekPickupPointByCode(
            token,
            pointCode
        );

    const pointAddress =
        String(
            point?.location?.address_full ||
            point?.location?.address ||
            bratchikovOrder?.delivery
                ?.address ||
            'Санкт-Петербург, ул. 10-я Советская, д. 1-3, лит. А, оф. пом. 6-Н'
        ).trim();

    const cdekNumber =
        String(
            cdekEntity?.cdek_number ||
            cdekOrder?.cdek_number ||
            '10328422817'
        ).trim();

    await updateBitrixDeliveryOnly({
        dealId:
            bratchikovDealId,
        type:
            'ПВЗ',
        address:
            `ПВЗ СДЭК ${pointCode} — ${pointAddress}`,
        cost:
            bratchikovOrder
                ?.delivery?.price ||
            0
    });

    const [
        barcodePdf,
        waybillPdf
    ] =
        await Promise.all([
            cdekCreatePrintPdf({
                token,
                kind:
                    'barcodes',
                orderUuid:
                    cdekOrder.uuid
            }),
            cdekCreatePrintPdf({
                token,
                kind:
                    'orders',
                orderUuid:
                    cdekOrder.uuid
            })
        ]);

    const bratchikovComment =
        [
            '🚚 ДОСТАВКА СДЭК',
            'Получатель: Братчиков Олег',
            `ПВЗ: ${pointCode}`,
            `Адрес: ${pointAddress}`,
            `Номер СДЭК: ${cdekNumber}`,
            `№ ИМ: ${bratchikovOrderId}`,
            `Отправление: Санкт-Петербург, ул. Маршала Казакова, 58с1`,
            '',
            'Во вложении: наклейка СДЭК и накладная.'
        ].join('\n');

    const bratchikovCommentId =
        await addBitrixTimelineComment({
            dealId:
                bratchikovDealId,
            comment:
                bratchikovComment,
            files: [
                {
                    name:
                        `CDEK_наклейка_${cdekNumber || pointCode}.pdf`,
                    buffer:
                        barcodePdf.buffer
                },
                {
                    name:
                        `CDEK_накладная_${cdekNumber || pointCode}.pdf`,
                    buffer:
                        waybillPdf.buffer
                }
            ]
        });

    const selfPickupAddress =
        CDEK_FROM_ADDRESS ||
        'Санкт-Петербург, улица Маршала Казакова, 58с1';

    await updateBitrixDeliveryOnly({
        dealId:
            selfPickupDealId,
        type:
            'САМОВЫВОЗ',
        address:
            selfPickupAddress,
        cost:
            0
    });

    const selfPickupCommentId =
        await addBitrixTimelineComment({
            dealId:
                selfPickupDealId,
            comment:
                [
                    '📦 САМОВЫВОЗ',
                    `Адрес выдачи: ${selfPickupAddress}`,
                    `№ ИМ: ${selfPickupOrderId}`,
                    'Заказ оплачен.',
                    'Доставка СДЭК не требуется.'
                ].join('\n')
        });

    console.log(
        'Bitrix delivery fix result:',
        JSON.stringify({
            bratchikov: {
                dealId:
                    Number(
                        bratchikovDealId
                    ),
                orderId:
                    bratchikovOrderId,
                pointCode,
                pointAddress,
                cdekNumber,
                commentId:
                    bratchikovCommentId,
                barcodePrintUuid:
                    barcodePdf.printUuid,
                waybillPrintUuid:
                    waybillPdf.printUuid
            },
            selfPickup: {
                dealId:
                    Number(
                        selfPickupDealId
                    ),
                orderId:
                    selfPickupOrderId,
                address:
                    selfPickupAddress,
                commentId:
                    selfPickupCommentId
            }
        })
    );
}


async function runBitrixDeliveryCleanup() {
    if (BITRIX_DELIVERY_CLEANUP_MODE !== 'execute') {
        return;
    }

    const deleted = [];
    const failed = [];

    for (const id of [479, 481]) {
        try {
            await bitrixCall(
                'crm.timeline.comment.delete',
                { id: Number(id) }
            );

            deleted.push(id);
        } catch (error) {
            failed.push({
                id,
                error:
                    error.response?.data ||
                    error.message
            });
        }

        await sleep(250);
    }

    console.log(
        'Bitrix delivery cleanup result:',
        JSON.stringify({
            deleted,
            failed
        })
    );
}



async function runBitrixContactRepair() {
    if (BITRIX_CONTACT_REPAIR_MODE !== 'execute') {
        return;
    }

    const orderId =
        '1790761621151-1s9wg8';

    const paymentResult =
        await fetchAllYooKassaPayments();

    const payment =
        paymentResult.payments.find(item =>
            String(
                item?.metadata?.orderId ||
                ''
            ).trim() === orderId
        );

    if (!payment) {
        throw new Error(
            'Платеж заказа #300920261247 не найден'
        );
    }

    const order =
        await buildPaidOrderPayload(
            payment
        );

    const dealId =
        await findExistingBitrixDeal(
            orderId
        );

    if (!dealId) {
        throw new Error(
            'Сделка заказа #300920261247 не найдена'
        );
    }

    const deal =
        await bitrixCall(
            'crm.deal.get',
            {
                id:
                    Number(dealId)
            }
        );

    const contactId =
        Number(
            deal?.CONTACT_ID ||
            0
        );

    if (!contactId) {
        throw new Error(
            'У сделки #300920261247 нет связанного контакта'
        );
    }

    const before =
        await bitrixCall(
            'crm.contact.get',
            {
                id:
                    contactId
            }
        );

    const customer = {
        ...order.customer,
        name:
            String(
                order?.customer?.name ||
                payment?.metadata
                    ?.customerName ||
                ''
            ).trim(),
        phone:
            String(
                order?.customer?.phone ||
                payment?.metadata
                    ?.customerPhone ||
                ''
            ).trim(),
        email:
            String(
                order?.customer?.email ||
                payment?.metadata
                    ?.customerEmail ||
                ''
            ).trim()
    };

    await enrichExistingBitrixContact(
        contactId,
        customer
    );

    const after =
        await bitrixCall(
            'crm.contact.get',
            {
                id:
                    contactId
            }
        );

    console.log(
        'Bitrix contact repair result:',
        JSON.stringify({
            orderId,
            publicOrderNumber:
                getPublicOrderNumber(
                    orderId
                ),
            dealId:
                Number(dealId),
            contactId,
            sourceCustomer:
                customer,
            before: {
                name:
                    [
                        before?.LAST_NAME,
                        before?.NAME,
                        before?.SECOND_NAME
                    ]
                        .filter(Boolean)
                        .join(' ')
                        .trim(),
                phones:
                    (before?.PHONE || [])
                        .map(item =>
                            item?.VALUE
                        ),
                emails:
                    (before?.EMAIL || [])
                        .map(item =>
                            item?.VALUE
                        )
            },
            after: {
                name:
                    [
                        after?.LAST_NAME,
                        after?.NAME,
                        after?.SECOND_NAME
                    ]
                        .filter(Boolean)
                        .join(' ')
                        .trim(),
                phones:
                    (after?.PHONE || [])
                        .map(item =>
                            item?.VALUE
                        ),
                emails:
                    (after?.EMAIL || [])
                        .map(item =>
                            item?.VALUE
                        )
            }
        })
    );
}

async function runBitrixCdekDocsBackfill() {
    if (BITRIX_CDEK_DOCS_MODE !== 'execute') {
        return;
    }

    if (!isBitrixConfigured()) {
        throw new Error(
            'BITRIX_WEBHOOK_URL не настроен'
        );
    }

    const token =
        await getCdekToken();

    const paymentResult =
        await fetchAllYooKassaPayments();

    const candidates =
        paymentResult.payments.filter(payment => {
            const amount =
                Number(
                    payment?.amount?.value ||
                    0
                );

            const refunded =
                Number(
                    payment?.refunded_amount?.value ||
                    0
                );

            const deliveryMethod =
                String(
                    payment?.metadata
                        ?.deliveryMethod ||
                    ''
                );

            return (
                payment?.status === 'succeeded' &&
                payment?.paid === true &&
                amount > 0 &&
                refunded <= 0 &&
                !/САМОВЫВОЗ|SELF\s*PICKUP/i.test(
                    deliveryMethod
                )
            );
        });

    const bratchikovOrderId =
        '1790067172022-v5swmy';

    const results = [];
    let attached = 0;
    let alreadyAttached = 0;
    let skipped = 0;
    let failed = 0;

    for (const payment of candidates) {
        const orderId =
            String(
                payment?.metadata?.orderId ||
                ''
            ).trim();

        const item = {
            orderId,
            paymentId:
                payment?.id || '',
            status:
                'pending'
        };

        try {
            if (!orderId) {
                skipped += 1;
                item.status = 'skipped';
                item.reason =
                    'missing_order_id';
                results.push(item);
                continue;
            }

            // У Братчикова комплект уже прикреплен ранее.
            if (orderId === bratchikovOrderId) {
                alreadyAttached += 1;
                item.status =
                    'already_attached';
                results.push(item);

                upsertLocalOrder({
                    orderId,
                    bitrixCdekDocsAttached:
                        true,
                    bitrixCdekDocsAttachedAt:
                        new Date().toISOString()
                });

                continue;
            }

            const localOrder =
                readOrders().find(order =>
                    String(
                        order?.orderId ||
                        ''
                    ) === orderId
                );

            if (
                localOrder
                    ?.bitrixCdekDocsAttached
            ) {
                alreadyAttached += 1;
                item.status =
                    'already_attached';
                results.push(item);
                continue;
            }

            const dealId =
                await findExistingBitrixDeal(
                    orderId
                );

            if (!dealId) {
                throw new Error(
                    'Сделка Bitrix24 не найдена'
                );
            }

            const cdekOrder =
                await cdekBackfillFindExisting(
                    token,
                    orderId
                );

            if (!cdekOrder?.uuid) {
                throw new Error(
                    'Отправление CDEK не найдено'
                );
            }

            const detailsResponse =
                await axios.get(
                    `${CDEK_API}/orders/${cdekOrder.uuid}`,
                    {
                        headers: {
                            Authorization:
                                `Bearer ${token}`
                        },
                        timeout:
                            10000
                    }
                );

            const entity =
                detailsResponse.data?.entity ||
                cdekOrder;

            const cdekNumber =
                String(
                    entity?.cdek_number ||
                    cdekOrder?.cdek_number ||
                    ''
                ).trim();

            const [
                barcodePdf,
                waybillPdf
            ] =
                await Promise.all([
                    cdekCreatePrintPdf({
                        token,
                        kind:
                            'barcodes',
                        orderUuid:
                            cdekOrder.uuid
                    }),
                    cdekCreatePrintPdf({
                        token,
                        kind:
                            'orders',
                        orderUuid:
                            cdekOrder.uuid
                    })
                ]);

            const commentId =
                await addBitrixTimelineComment({
                    dealId,
                    comment: [
                        '📎 ДОКУМЕНТЫ СДЭК',
                        cdekNumber
                            ? `Номер СДЭК: ${cdekNumber}`
                            : '',
                        `№ ИМ: ${orderId}`,
                        '',
                        'Во вложении: наклейка СДЭК и накладная СДЭК.'
                    ]
                        .filter(Boolean)
                        .join('\n'),
                    files: [
                        {
                            name:
                                `CDEK_наклейка_${cdekNumber || orderId}.pdf`,
                            buffer:
                                barcodePdf.buffer
                        },
                        {
                            name:
                                `CDEK_накладная_${cdekNumber || orderId}.pdf`,
                            buffer:
                                waybillPdf.buffer
                        }
                    ]
                });

            upsertLocalOrder({
                orderId,
                paymentId:
                    payment?.id,
                bitrixDealId:
                    Number(dealId),
                cdekUuid:
                    cdekOrder.uuid,
                cdekNumber,
                bitrixCdekDocsAttached:
                    true,
                bitrixCdekDocsAttachedAt:
                    new Date().toISOString(),
                bitrixCdekDocsCommentId:
                    commentId
            });

            attached += 1;
            item.status = 'attached';
            item.dealId =
                Number(dealId);
            item.cdekNumber =
                cdekNumber;
            item.commentId =
                commentId;
            item.barcodePrintUuid =
                barcodePdf.printUuid;
            item.waybillPrintUuid =
                waybillPdf.printUuid;
        } catch (error) {
            failed += 1;
            item.status = 'error';
            item.error =
                error.response?.data
                    ? JSON.stringify(
                        error.response.data
                    )
                    : error.message;
        }

        results.push(item);
        await sleep(500);
    }

    console.log(
        'Bitrix CDEK docs backfill result:',
        JSON.stringify({
            candidates:
                candidates.length,
            attached,
            alreadyAttached,
            skipped,
            failed,
            results
        })
    );
}

async function runBitrixPaidBackfill() {
    if (
        !['dry-run', 'execute'].includes(
            BITRIX_PAID_BACKFILL_MODE
        )
    ) {
        return;
    }

    if (!isBitrixConfigured()) {
        throw new Error(
            'BITRIX_WEBHOOK_URL не настроен'
        );
    }

    const paymentResult =
        await fetchAllYooKassaPayments();

    const candidates =
        paymentResult.payments.filter(payment => {
            const amount =
                Number(
                    payment?.amount?.value ||
                    0
                );

            const refunded =
                Number(
                    payment?.refunded_amount?.value ||
                    0
                );

            return (
                payment?.status === 'succeeded' &&
                payment?.paid === true &&
                amount > 0 &&
                refunded <= 0
            );
        });

    const results = [];
    let existing = 0;
    let missing = 0;
    let created = 0;
    let failed = 0;

    for (const payment of candidates) {
        const orderId =
            String(
                payment?.metadata?.orderId ||
                ''
            ).trim();

        const item = {
            paymentId:
                payment?.id || '',
            orderId,
            amount:
                Number(
                    payment?.amount?.value ||
                    0
                ),
            status:
                'pending'
        };

        try {
            if (!orderId) {
                throw new Error(
                    'У платежа отсутствует orderId'
                );
            }

            const dealBefore =
                await findExistingBitrixDeal(
                    orderId
                );

            if (dealBefore) {
                existing += 1;
                item.status =
                    'already_exists';
                item.dealId =
                    Number(dealBefore);
                results.push(item);
                await sleep(200);
                continue;
            }

            missing += 1;

            if (
                BITRIX_PAID_BACKFILL_MODE ===
                'dry-run'
            ) {
                item.status = 'missing';
                results.push(item);
                await sleep(200);
                continue;
            }

            const order =
                await buildPaidOrderPayload(
                    payment
                );

            const dealId =
                await syncOrderToBitrix(
                    order
                );

            if (!dealId) {
                throw new Error(
                    'Bitrix24 не вернул ID сделки'
                );
            }

            await moveBitrixDealToPaid({
                dealId,
                payment
            });

            try {
                await bitrixCall(
                    'crm.item.update',
                    {
                        entityTypeId: 2,
                        id: Number(dealId),
                        fields: {
                            begindate:
                                String(
                                    payment?.created_at ||
                                    ''
                                ).slice(0, 10)
                        }
                    }
                );
            } catch (dateError) {
                console.error(
                    'Bitrix paid backfill date update error:',
                    dateError.response?.data ||
                    dateError.message
                );
            }

            upsertLocalOrder({
                orderId:
                    order.orderId,
                paymentId:
                    payment?.id,
                bitrixDealId:
                    Number(dealId),
                paymentStatus:
                    'succeeded',
                paid:
                    true
            });

            created += 1;
            item.status = 'imported';
            item.dealId = Number(dealId);
        } catch (error) {
            failed += 1;
            item.status = 'error';
            item.error =
                error.response?.data
                    ? JSON.stringify(
                        error.response.data
                    )
                    : error.message;
        }

        results.push(item);
        await sleep(350);
    }

    console.log(
        'Bitrix paid backfill result:',
        JSON.stringify({
            mode:
                BITRIX_PAID_BACKFILL_MODE,
            yooKassaPages:
                paymentResult.pages,
            candidates:
                candidates.length,
            existing,
            missing,
            created,
            failed,
            results
        })
    );
}

async function touchPaidUserLoyalty(payment) {
    try {
        return await touchUserPurchaseActivity({
            email:
                payment?.metadata?.customerEmail ||
                '',
            phone:
                payment?.metadata?.customerPhone ||
                '',
            purchasedAt:
                payment?.captured_at ||
                payment?.created_at ||
                new Date()
        });
    } catch (error) {
        console.error(
            'RTN loyalty purchase activity error:',
            error.message
        );

        return {
            ok: false,
            error: error.message
        };
    }
}

app.post('/api/yookassa/webhook', async (req, res) => {
    try {
        const event = req.body?.event;
        const notifiedPayment = req.body?.object;

        console.log(
            `YooKassa webhook received: event=${event || 'UNKNOWN'}, payment=${notifiedPayment?.id || 'NO_ID'}`
        );

        if (event !== 'payment.succeeded') {
            return res.status(200).json({
                ok: true,
                ignored: true
            });
        }

        const paymentId = notifiedPayment?.id;

        if (!paymentId) {
            return res.status(400).json({
                error: 'В уведомлении нет payment id'
            });
        }

        // Проверяем платеж повторным запросом к ЮKassa,
        // а не доверяем одному только телу webhook.
        const payment =
            await getYooKassaPayment(paymentId);

        if (
            payment?.status !== 'succeeded' ||
            payment?.paid !== true
        ) {
            return res.status(409).json({
                error: 'Статус платежа не подтвержден ЮKassa'
            });
        }

        upsertLocalOrder({
            orderId: payment?.metadata?.orderId,
            paymentId: payment?.id,
            paymentStatus: payment?.status,
            paid: true,
            paidAt: payment?.captured_at || new Date().toISOString()
        });

        // Convert the cart only after a verified successful payment, not
        // when the customer merely opens the payment page.
        try {
            await markCheckoutByEmail(payment?.metadata?.customerEmail || '');
        } catch (marketingError) {
            console.error('RTN paid-cart conversion error:', marketingError.message);
        }

        // Persist the payment proof for 1C only after an API-verified succeeded payment.
        try {
            const verifiedCheckout = readOrders().find(order => String(order.orderId || '') === String(payment?.metadata?.orderId || '') && Array.isArray(order.items) && order.items.length);
            await getRtnOrdersExchange().recordVerifiedPayment(payment, verifiedCheckout);
        } catch (proofError) {
            console.error('1C verified payment proof storage error:', proofError.message);
            await notifyOneCExchange('🚨 RTN.PRO → 1С: оплаченный заказ ' + String(payment?.metadata?.orderId || '') + ' не поставлен в очередь 1С. Причина: ' + proofError.message, false);
        }

        // Queue estimates only after payment.succeeded has been verified against YooKassa.
        try {
            const paidOrder = readOrders().find(order => String(order.orderId || '') === String(payment?.metadata?.orderId || '') && Array.isArray(order.items) && order.items.length);
            if (paidOrder) await recordPaidPurchase(payment, paidOrder);
        } catch (refillError) {
            console.error('RTN replenishment queue error:', refillError.message);
        }

        // Send exactly once for a YooKassa-verified paid order, independently of the webhook response.
        try {
            const paidOrderForMail=readOrders().find(o=>String(o.orderId||'')===String(payment?.metadata?.orderId||''));
            sendPaidOrderConfirmation(payment,paidOrderForMail).catch(mailError=>console.error('RTN paid order email:',mailError.code||mailError.message));
        } catch(mailError) {console.error('RTN order payment email:',mailError.code||mailError.message);}

        await touchPaidUserLoyalty(payment);

        // SafeRoute подтверждаем только после повторной проверки payment.succeeded
        // напрямую через API ЮKassa. Сбой доставки не должен ломать оплату.
        try {
            const safeRouteResult =
                await confirmPaidSafeRouteOrder(
                    payment
                );

            if (safeRouteResult?.ok) {
                console.log(
                    `SafeRoute order ${safeRouteResult.orderId}: payment confirmed`
                );
            }
        } catch (safeRouteError) {
            console.error(
                'SafeRoute paid order confirmation error:',
                safeRouteError?.safeRouteResult ||
                safeRouteError?.message ||
                safeRouteError
            );
        }

        // Сначала Telegram. Подтверждение уже перепроверено через API ЮKassa,
        // поэтому сообщение означает реальную успешную оплату.
        let telegramDeliveryError = null;

        try {
            const sent =
                await sendPaidOrderToTelegram(
                    payment
                );

            if (sent) {
                console.log(
                    `YooKassa payment ${paymentId}: paid notification sent to Telegram`
                );
            }
        } catch (telegramError) {
            telegramDeliveryError = telegramError;
            console.error(
                'RTN paid order Telegram error:',
                telegramError.response?.data ||
                telegramError.message
            );
        }

        // В Bitrix24 передаем заказ только после подтвержденной оплаты.
        try {
            const dealId =
                await syncPaidOrderToBitrix(
                    payment
                );

            console.log(
                `YooKassa payment ${paymentId}: paid order synced to Bitrix24 deal ${dealId}`
            );

            try {
                const referralReward =
                    await awardReferralCoinsForPayment(
                        payment,
                        dealId
                    );

                if (referralReward?.rewardCoins > 0) {
                    console.log(
                        `RTN referral reward: +${referralReward.rewardCoins} RC for payment ${paymentId}`
                    );
                }
            } catch (referralError) {
                console.error(
                    'RTN referral reward error:',
                    referralError.message
                );
            }
        } catch (bitrixError) {
            console.error(
                'YooKassa Bitrix24 paid sync error:',
                bitrixError.response?.data ||
                bitrixError.message
            );
        }

        // Если Telegram временно недоступен, не подтверждаем webhook как
        // обработанный: ЮKassa повторит доставку, и оплаченный заказ не потеряется.
        if (telegramDeliveryError) {
            return res.status(502).json({
                ok: false,
                retry: true,
                error: 'Telegram notification delivery failed'
            });
        }

        return res.status(200).json({
            ok: true
        });

    } catch (error) {
        console.error(
            'YooKassa webhook error:',
            error.response?.data || error.message
        );

        return res.status(500).json({
            error: 'Не удалось обработать уведомление ЮKassa'
        });
    }
});


// ============================================================
// CDEK TOKEN
// ============================================================

let cdekToken = null;
let cdekTokenExpiresAt = 0;
let cdekTokenPromise = null;

async function getCdekToken() {
    const now = Date.now();

    if (cdekToken && now < cdekTokenExpiresAt - 60000) {
        return cdekToken;
    }

    // Не запускаем несколько OAuth-запросов одновременно:
    // health/search/calculate могут прийти почти в один момент после cold start Render.
    if (cdekTokenPromise) {
        return cdekTokenPromise;
    }

    cdekTokenPromise = axios.post(
        `${CDEK_API}/oauth/token`,
        new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: CDEK_ACCOUNT,
            client_secret: CDEK_SECRET
        }),
        {
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            timeout: 7000
        }
    ).then(response => {
        cdekToken = response.data.access_token;
        cdekTokenExpiresAt =
            Date.now() + ((response.data.expires_in || 3600) * 1000);

        return cdekToken;
    }).finally(() => {
        cdekTokenPromise = null;
    });

    return cdekTokenPromise;
}

// ============================================================
// КЭШ
// ============================================================

const cityCache = new Map();
const CITY_CACHE_TTL = 10 * 60 * 1000;

function getCached(cache, key) {
    const value = cache.get(key);

    if (!value) return null;

    if (Date.now() - value.time > CITY_CACHE_TTL) {
        cache.delete(key);
        return null;
    }

    return value.data;
}

function setCached(cache, key, data) {
    cache.set(key, {
        time: Date.now(),
        data
    });
}


// ============================================================
// CDEK TARIFF META CACHE
// ============================================================

let tariffModeMap = new Map();
let tariffModeExpiresAt = 0;
let tariffModePromise = null;

async function getTariffModeMap(token) {
    const now = Date.now();

    if (tariffModeMap.size && now < tariffModeExpiresAt) {
        return tariffModeMap;
    }

    if (tariffModePromise) {
        return tariffModePromise;
    }

    tariffModePromise = axios.get(
        `${CDEK_API}/calculator/alltariffs`,
        {
            headers: {
                Authorization: `Bearer ${token}`
            },
            params: {
                lang: 'rus'
            },
            timeout: 6000
        }
    ).then(response => {
        const map = new Map();
        const tariffGroups = response.data?.tariff_codes || [];

        tariffGroups.forEach(group => {
            // Текущий формат alltariffs:
            // tariff -> delivery_modes[] -> tariff_code + delivery_mode.
            if (Array.isArray(group.delivery_modes)) {
                group.delivery_modes.forEach(mode => {
                    const code = Number(mode.tariff_code);
                    const deliveryMode = Number(mode.delivery_mode);

                    if (code && deliveryMode) {
                        map.set(code, deliveryMode);
                    }
                });
            }

            // Обратная совместимость со старым плоским форматом.
            const flatCode = Number(group.tariff_code);
            const flatMode = Number(group.delivery_mode);

            if (flatCode && flatMode) {
                map.set(flatCode, flatMode);
            }
        });

        tariffModeMap = map;
        tariffModeExpiresAt = Date.now() + 12 * 60 * 60 * 1000;

        return tariffModeMap;
    }).catch(error => {
        console.warn(
            'CDEK alltariffs warning:',
            error.response?.data || error.message
        );

        // Расчёт всё равно попробуем выполнить:
        // часть ответов tarifflist содержит delivery_mode непосредственно.
        return new Map();
    }).finally(() => {
        tariffModePromise = null;
    });

    return tariffModePromise;
}

const deliveryCache = new Map();
const DELIVERY_CACHE_TTL = 10 * 60 * 1000;

function getDeliveryCached(key) {
    const value = deliveryCache.get(key);

    if (!value) return null;

    if (Date.now() - value.time > DELIVERY_CACHE_TTL) {
        deliveryCache.delete(key);
        return null;
    }

    return value.data;
}

function setDeliveryCached(key, data) {
    deliveryCache.set(key, {
        time: Date.now(),
        data
    });
}

// ============================================================
// HEALTH
// ============================================================

app.get('/api/articles', (req, res) => {
    const articles = readBlogArticles()
        .filter(article => article.status === 'published')
        .sort((a, b) => String(b.datePublished).localeCompare(String(a.datePublished)));
    res.json(articles);
});

app.get('/api/articles/:slug', (req, res) => {
    const article = readBlogArticles().find(item =>
        item.status === 'published' && item.slug === String(req.params.slug || '').toLowerCase()
    );
    if (!article) return res.status(404).json({ error: 'Статья не найдена' });
    res.json(article);
});

app.get('/api/admin/articles', requireBlogAdmin, (req, res) => {
    res.json(readBlogArticles().sort((a, b) => String(b.dateModified).localeCompare(String(a.dateModified))));
});

app.get('/api/admin/marketing/replenishment', requireBlogAdmin, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const rows = getReplenishmentPlan(readOrders());
    return res.json({
        ok:true, sendingEnabled:false, source:'confirmed-local-payments',
        note:'Даты — оценки по порциям и четырём тренировкам в неделю. Отправка пока выключена.',
        rows
    });
});

app.get('/api/admin/orders', requireBlogAdmin, async (req, res) => {
    let syncError = '';
    if (String(req.query.refresh || '') === '1') {
        try {
            await syncRecentYooKassaPayments();
        } catch (error) {
            syncError = error.response?.data?.description || error.message;
            console.error('YooKassa orders sync error:', error.response?.data || error.message);
        }
    }
    const orders = readOrders().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json({ orders, syncError });
});

app.get('/api/admin/yookassa/payments-export', requireBlogAdmin, async (req, res) => {
    try {
        const result = await fetchAllYooKassaPayments();

        res.set('Cache-Control', 'no-store');

        return res.json({
            exportedAt: new Date().toISOString(),
            pages: result.pages,
            count: result.payments.length,
            payments: result.payments
        });
    } catch (error) {
        console.error(
            'YooKassa full export error:',
            error.response?.data || error.message
        );

        return res.status(502).json({
            error:
                error.response?.data?.description ||
                error.response?.data?.error ||
                error.message ||
                'Не удалось выгрузить платежи YooKassa'
        });
    }
});

app.get('/api/admin/yookassa/receipts-export', requireBlogAdmin, async (req, res) => {
    try {
        const result = await fetchAllYooKassaReceipts();

        res.set('Cache-Control', 'no-store');

        return res.json({
            exportedAt: new Date().toISOString(),
            pages: result.pages,
            count: result.receipts.length,
            receipts: result.receipts
        });
    } catch (error) {
        console.error(
            'YooKassa receipts export error:',
            error.response?.data || error.message
        );

        return res.status(502).json({
            error:
                error.response?.data?.description ||
                error.response?.data?.error ||
                error.message ||
                'Не удалось выгрузить чеки YooKassa'
        });
    }
});

app.get('/api/admin/bitrix/yookassa-audit', requireBlogAdmin, async (req, res) => {
    try {
        if (!isBitrixConfigured()) {
            return res.status(503).json({
                error: 'BITRIX_WEBHOOK_URL не настроен'
            });
        }

        const result = await fetchAllYooKassaPayments();

        const candidates = result.payments.filter(payment => {
            const amount = Number(payment?.amount?.value || 0);
            const refunded = Number(payment?.refunded_amount?.value || 0);

            return (
                payment?.status === 'succeeded' &&
                payment?.paid === true &&
                amount > 0 &&
                refunded <= 0
            );
        });

        const audit = [];

        for (const payment of candidates) {
            const metadata = payment?.metadata || {};

            const contactId = await findBitrixContactId(
                metadata.customerPhone,
                metadata.customerEmail
            );

            const dealId = await findExistingBitrixDeal(
                metadata.orderId
            );

            audit.push({
                paymentId: payment.id,
                orderId: metadata.orderId || '',
                createdAt: payment.created_at || '',
                amount: Number(payment?.amount?.value || 0),
                customerName: metadata.customerName || '',
                customerPhone: metadata.customerPhone || '',
                customerEmail: metadata.customerEmail || '',
                metadataBitrixDealId: metadata.bitrixDealId || '',
                contactId: contactId || null,
                dealId: dealId || null
            });

            await sleep(250);
        }

        return res.json({
            checkedAt: new Date().toISOString(),
            candidates: candidates.length,
            contactsFound: audit.filter(item => item.contactId).length,
            dealsFound: audit.filter(item => item.dealId).length,
            missingContacts: audit.filter(item => !item.contactId).length,
            missingDeals: audit.filter(item => !item.dealId).length,
            audit
        });
    } catch (error) {
        console.error(
            'Bitrix YooKassa audit error:',
            error.response?.data || error.message
        );

        return res.status(502).json({
            error:
                error.response?.data?.error_description ||
                error.response?.data?.description ||
                error.response?.data?.error ||
                error.message ||
                'Не удалось сверить YooKassa с Bitrix24'
        });
    }
});

app.post('/api/admin/bitrix/yookassa-import-next', requireBlogAdmin, async (req, res) => {
    const confirmation =
        String(req.body?.confirm || '').trim();

    if (confirmation !== 'IMPORT_VERIFIED_LEGACY_ORDERS') {
        return res.status(400).json({
            error:
                'Для запуска импорта передайте confirm=IMPORT_VERIFIED_LEGACY_ORDERS'
        });
    }

    const cutoffRaw =
        String(req.body?.cutoff || '').trim();

    const cutoff =
        cutoffRaw
            ? new Date(cutoffRaw)
            : null;

    if (
        !cutoff ||
        Number.isNaN(cutoff.getTime())
    ) {
        return res.status(400).json({
            error:
                'Нужно передать корректный cutoff проверенной выгрузки YooKassa'
        });
    }

    try {
        if (!isBitrixConfigured()) {
            return res.status(503).json({
                error: 'BITRIX_WEBHOOK_URL не настроен'
            });
        }

        const [
            paymentResult,
            receiptResult
        ] = await Promise.all([
            fetchAllYooKassaPayments(),
            fetchAllYooKassaReceipts()
        ]);

        const receiptsByPaymentId = new Map();

        for (const receipt of receiptResult.receipts) {
            if (
                receipt?.type === 'payment' &&
                receipt?.status === 'succeeded' &&
                receipt?.payment_id
            ) {
                receiptsByPaymentId.set(
                    String(receipt.payment_id),
                    receipt
                );
            }
        }

        const candidates =
            paymentResult.payments.filter(payment => {
                const amount =
                    Number(payment?.amount?.value || 0);

                const refunded =
                    Number(
                        payment?.refunded_amount?.value ||
                        0
                    );

                const createdAt =
                    new Date(payment?.created_at || 0);

                return (
                    payment?.status === 'succeeded' &&
                    payment?.paid === true &&
                    amount > 0 &&
                    refunded <= 0 &&
                    !Number.isNaN(createdAt.getTime()) &&
                    createdAt <= cutoff
                );
            });

        let existingDeals = 0;

        for (const payment of candidates) {
            const metadata =
                payment?.metadata || {};

            const orderId =
                String(metadata.orderId || '').trim();

            if (!orderId) {
                continue;
            }

            const existingDealId =
                await findExistingBitrixDeal(orderId);

            if (existingDealId) {
                existingDeals += 1;
                continue;
            }

            const receipt =
                receiptsByPaymentId.get(
                    String(payment.id)
                );

            if (!receipt) {
                return res.status(409).json({
                    error:
                        'Не найден успешный фискальный чек платежа',
                    paymentId:
                        payment.id,
                    orderId
                });
            }

            const legacyOrder =
                legacyOrderFromYooKassaReceipt(
                    payment,
                    receipt
                );

            const contactBefore =
                await findBitrixContactId(
                    legacyOrder.customer.phone,
                    legacyOrder.customer.email
                );

            const dealId =
                await syncOrderToBitrix(
                    legacyOrder
                );

            if (!dealId) {
                throw new Error(
                    'Bitrix24 не вернул ID сделки'
                );
            }

            await moveBitrixDealToPaid({
                dealId,
                payment
            });

            try {
                await bitrixCall(
                    'crm.item.update',
                    {
                        entityTypeId: 2,
                        id: Number(dealId),
                        fields: {
                            begindate:
                                String(
                                    payment.created_at ||
                                    ''
                                ).slice(0, 10)
                        }
                    }
                );
            } catch (dateError) {
                console.error(
                    'Legacy Bitrix deal date update error:',
                    dateError.response?.data ||
                    dateError.message
                );
            }

            const contactAfter =
                await findBitrixContactId(
                    legacyOrder.customer.phone,
                    legacyOrder.customer.email
                );

            return res.json({
                ok: true,
                done: false,
                imported: {
                    paymentId:
                        payment.id,
                    orderId:
                        legacyOrder.orderId,
                    amount:
                        legacyOrder.amount,
                    customerName:
                        legacyOrder.customer.name,
                    contactId:
                        contactAfter ||
                        contactBefore ||
                        null,
                    dealId:
                        Number(dealId),
                    items:
                        legacyOrder.items.length,
                    deliveryPrice:
                        legacyOrder.delivery.price,
                    contactCreated:
                        !contactBefore &&
                        Boolean(contactAfter)
                },
                existingDealsBefore:
                    existingDeals,
                totalCandidates:
                    candidates.length
            });
        }

        return res.json({
            ok: true,
            done: true,
            imported: null,
            existingDealsBefore:
                existingDeals,
            totalCandidates:
                candidates.length,
            message:
                'Все проверенные исторические заказы уже есть в Bitrix24'
        });

    } catch (error) {
        console.error(
            'Legacy YooKassa -> Bitrix next import error:',
            error.response?.data ||
            error.message
        );

        return res.status(502).json({
            error:
                error.response?.data?.error_description ||
                error.response?.data?.description ||
                error.response?.data?.error ||
                error.message ||
                'Не удалось импортировать следующий заказ YooKassa в Bitrix24'
        });
    }
});

app.post('/api/admin/bitrix/yookassa-import', requireBlogAdmin, async (req, res) => {
    const confirmation =
        String(req.body?.confirm || '').trim();

    if (confirmation !== 'IMPORT_VERIFIED_LEGACY_ORDERS') {
        return res.status(400).json({
            error:
                'Для запуска импорта передайте confirm=IMPORT_VERIFIED_LEGACY_ORDERS'
        });
    }

    const cutoffRaw =
        String(req.body?.cutoff || '').trim();

    const cutoff =
        cutoffRaw
            ? new Date(cutoffRaw)
            : null;

    if (
        !cutoff ||
        Number.isNaN(cutoff.getTime())
    ) {
        return res.status(400).json({
            error:
                'Нужно передать корректный cutoff проверенной выгрузки YooKassa'
        });
    }

    try {
        if (!isBitrixConfigured()) {
            return res.status(503).json({
                error: 'BITRIX_WEBHOOK_URL не настроен'
            });
        }

        const [
            paymentResult,
            receiptResult
        ] = await Promise.all([
            fetchAllYooKassaPayments(),
            fetchAllYooKassaReceipts()
        ]);

        const receiptsByPaymentId = new Map();

        for (const receipt of receiptResult.receipts) {
            if (
                receipt?.type === 'payment' &&
                receipt?.status === 'succeeded' &&
                receipt?.payment_id
            ) {
                receiptsByPaymentId.set(
                    String(receipt.payment_id),
                    receipt
                );
            }
        }

        const candidates =
            paymentResult.payments.filter(payment => {
                const amount =
                    Number(payment?.amount?.value || 0);

                const refunded =
                    Number(
                        payment?.refunded_amount?.value ||
                        0
                    );

                const createdAt =
                    new Date(payment?.created_at || 0);

                return (
                    payment?.status === 'succeeded' &&
                    payment?.paid === true &&
                    amount > 0 &&
                    refunded <= 0 &&
                    !Number.isNaN(createdAt.getTime()) &&
                    createdAt <= cutoff
                );
            });

        const results = [];

        for (const payment of candidates) {
            const metadata =
                payment?.metadata || {};

            const orderId =
                String(metadata.orderId || '').trim();

            const result = {
                paymentId:
                    payment?.id || '',
                orderId,
                amount:
                    Number(payment?.amount?.value || 0),
                customerName:
                    metadata.customerName || '',
                status:
                    'pending'
            };

            try {
                if (!orderId) {
                    throw new Error(
                        'У платежа отсутствует orderId'
                    );
                }

                const receipt =
                    receiptsByPaymentId.get(
                        String(payment.id)
                    );

                if (!receipt) {
                    throw new Error(
                        'Не найден успешный фискальный чек платежа'
                    );
                }

                const legacyOrder =
                    legacyOrderFromYooKassaReceipt(
                        payment,
                        receipt
                    );

                const contactBefore =
                    await findBitrixContactId(
                        legacyOrder.customer.phone,
                        legacyOrder.customer.email
                    );

                const dealBefore =
                    await findExistingBitrixDeal(
                        legacyOrder.orderId
                    );

                const dealId =
                    await syncOrderToBitrix(
                        legacyOrder
                    );

                if (!dealId) {
                    throw new Error(
                        'Bitrix24 не вернул ID сделки'
                    );
                }

                await moveBitrixDealToPaid({
                    dealId,
                    payment
                });

                // Сохраняем фактическую дату исторического заказа
                // в стандартном поле начала сделки.
                try {
                    await bitrixCall(
                        'crm.item.update',
                        {
                            entityTypeId: 2,
                            id: Number(dealId),
                            fields: {
                                begindate:
                                    String(
                                        payment.created_at ||
                                        ''
                                    ).slice(0, 10)
                            }
                        }
                    );
                } catch (dateError) {
                    console.error(
                        'Legacy Bitrix deal date update error:',
                        dateError.response?.data ||
                        dateError.message
                    );
                }

                const contactAfter =
                    await findBitrixContactId(
                        legacyOrder.customer.phone,
                        legacyOrder.customer.email
                    );

                result.status =
                    dealBefore
                        ? 'already_exists'
                        : 'imported';

                result.contactId =
                    contactAfter ||
                    contactBefore ||
                    null;

                result.dealId =
                    Number(dealId);

                result.items =
                    legacyOrder.items.length;

                result.deliveryPrice =
                    legacyOrder.delivery.price;

                result.contactCreated =
                    !contactBefore &&
                    Boolean(contactAfter);

                result.dealCreated =
                    !dealBefore;

            } catch (itemError) {
                result.status = 'error';
                result.error =
                    itemError.response?.data?.error_description ||
                    itemError.response?.data?.description ||
                    itemError.response?.data?.error ||
                    itemError.message ||
                    'Ошибка импорта';
            }

            results.push(result);

            await sleep(350);
        }

        return res.json({
            importedAt:
                new Date().toISOString(),

            cutoff:
                cutoff.toISOString(),

            candidates:
                candidates.length,

            imported:
                results.filter(
                    item => item.status === 'imported'
                ).length,

            alreadyExists:
                results.filter(
                    item => item.status === 'already_exists'
                ).length,

            errors:
                results.filter(
                    item => item.status === 'error'
                ).length,

            contactsCreated:
                results.filter(
                    item => item.contactCreated
                ).length,

            dealsCreated:
                results.filter(
                    item => item.dealCreated
                ).length,

            results
        });

    } catch (error) {
        console.error(
            'Legacy YooKassa -> Bitrix import error:',
            error.response?.data ||
            error.message
        );

        return res.status(502).json({
            error:
                error.response?.data?.error_description ||
                error.response?.data?.description ||
                error.response?.data?.error ||
                error.message ||
                'Не удалось импортировать историю YooKassa в Bitrix24'
        });
    }
});

app.patch('/api/admin/orders/:id/status', requireBlogAdmin, (req, res) => {
    const allowed = ['new', 'processing', 'ready', 'shipped', 'completed', 'cancelled'];
    const fulfillmentStatus = String(req.body?.status || '').trim().toLowerCase();
    if (!allowed.includes(fulfillmentStatus)) {
        return res.status(400).json({ error: 'Некорректный статус заказа' });
    }
    const orders = readOrders();
    const index = orders.findIndex(order => String(order.id) === String(req.params.id));
    if (index < 0) return res.status(404).json({ error: 'Заказ не найден' });
    orders[index] = { ...orders[index], fulfillmentStatus, updatedAt: new Date().toISOString() };
    writeOrders(orders);
    res.json(orders[index]);
});

app.get('/api/blog-images/:filename', (req, res) => {
    const filename = path.basename(String(req.params.filename || ''));
    if (!/^[a-z0-9-]+\.(?:jpg|jpeg|png|webp)$/i.test(filename)) {
        return res.status(400).json({ error: 'Некорректное имя файла' });
    }
    const file = path.join(path.dirname(BLOG_DATA_FILE), 'images', filename);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'Изображение не найдено' });
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(file);
});

app.post('/api/admin/article-images', requireBlogAdmin, (req, res) => {
    try {
        const match = String(req.body?.dataUrl || '').match(/^data:image\/(jpeg|png|webp);base64,([a-z0-9+/=]+)$/i);
        if (!match) return res.status(400).json({ error: 'Поддерживаются JPG, PNG и WEBP' });
        const buffer = Buffer.from(match[2], 'base64');
        if (!buffer.length || buffer.length > 8 * 1024 * 1024) {
            return res.status(400).json({ error: 'Размер изображения должен быть не больше 8 МБ' });
        }
        const extension = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
        const filename = `${Date.now()}-${crypto.randomBytes(5).toString('hex')}.${extension}`;
        const directory = path.join(path.dirname(BLOG_DATA_FILE), 'images');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, filename), buffer);
        res.status(201).json({ url: `${PUBLIC_API_URL}/api/blog-images/${filename}` });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/admin/articles', requireBlogAdmin, (req, res) => {
    try {
        const articles = readBlogArticles();
        const article = normalizeBlogArticle(req.body || {});
        if (articles.some(item => item.slug === article.slug)) {
            return res.status(409).json({ error: 'Статья с таким slug уже существует' });
        }
        articles.push(article);
        writeBlogArticles(articles);
        res.status(201).json(article);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.put('/api/admin/articles/:id', requireBlogAdmin, (req, res) => {
    try {
        const articles = readBlogArticles();
        const index = articles.findIndex(item => String(item.id) === String(req.params.id));
        if (index < 0) return res.status(404).json({ error: 'Статья не найдена' });
        const article = normalizeBlogArticle(req.body || {}, articles[index]);
        if (articles.some((item, itemIndex) => itemIndex !== index && item.slug === article.slug)) {
            return res.status(409).json({ error: 'Статья с таким slug уже существует' });
        }
        if (article.status === 'published' && !article.datePublished) article.datePublished = new Date().toISOString();
        articles[index] = article;
        writeBlogArticles(articles);
        res.json(article);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.delete('/api/admin/articles/:id', requireBlogAdmin, (req, res) => {
    const articles = readBlogArticles();
    const filtered = articles.filter(item => String(item.id) !== String(req.params.id));
    if (filtered.length === articles.length) return res.status(404).json({ error: 'Статья не найдена' });
    writeBlogArticles(filtered);
    res.json({ ok: true });
});

app.get('/api/saferoute/health', async (req, res) => {
    if (!isSafeRouteConfigured()) {
        return res.status(503).json({
            ok: false,
            configured: false,
            error: 'SafeRoute is not configured'
        });
    }

    try {
        const api = await getSafeRouteApi();
        const result = await api.user.getData(
            SAFEROUTE_TOKEN
        );

        const success =
            Number(result?.status || 0) >= 200 &&
            Number(result?.status || 0) < 300 &&
            !result?.error;

        return res.status(success ? 200 : 502).json({
            ok: success,
            configured: true,
            shopId: SAFEROUTE_SHOP_ID,
            upstreamStatus:
                result?.status || null,
            error:
                result?.error?.message ||
                result?.error?.code ||
                null
        });
    } catch (error) {
        console.error(
            'SafeRoute health error:',
            error?.message || error
        );

        return res.status(502).json({
            ok: false,
            configured: true,
            shopId: SAFEROUTE_SHOP_ID,
            error: 'SafeRoute connection failed'
        });
    }
});

app.get('/api/saferoute/selection', (req, res) => {
    const rtSession = normalizeSafeRouteWidgetSession(
        req.query?.rtSession
    );

    if (!rtSession) {
        return res.status(400).json({
            error: 'Invalid SafeRoute session'
        });
    }

    const snapshot = getSafeRouteWidgetSelection(rtSession);

    if (!snapshot) {
        return res.status(404).json({
            error: 'SafeRoute selection not found'
        });
    }

    res.set('Cache-Control', 'no-store');
    return res.json(snapshot);
});

async function safeRouteWidgetProxy(req, res) {
    if (!isSafeRouteConfigured()) {
        return res.status(503).json({
            status: 'server_error',
            error: 'SafeRoute is not configured'
        });
    }

    const rtSession = normalizeSafeRouteWidgetSession(
        req.query?.rtSession
    );

    const wildcardRoute =
        req.params && typeof req.params[0] === 'string'
            ? req.params[0]
            : '';

    const requestBody =
        req.body && typeof req.body === 'object'
            ? req.body
            : {};

    const routeCandidate =
        req.query?.url ||
        req.query?.route ||
        req.query?.action ||
        requestBody.url ||
        requestBody.route ||
        requestBody.action ||
        wildcardRoute;

    const widgetUrl =
        normalizeSafeRouteWidgetUrl(
            routeCandidate
        );

    if (!widgetUrl) {
        console.warn(
            'SafeRoute widget invalid route:',
            req.method,
            req.originalUrl,
            {
                queryKeys: Object.keys(req.query || {}),
                bodyKeys: Object.keys(requestBody || {})
            }
        );

        return res.status(400).json({
            status: 'request_error',
            error: 'Invalid SafeRoute widget url'
        });
    }

    const stripRoutingFields = source => {
        if (!source || typeof source !== 'object') {
            return {};
        }

        const clone = { ...source };
        delete clone.url;
        delete clone.route;
        delete clone.action;
        delete clone.rtSession;
        return clone;
    };

    const explicitData =
        req.method === 'GET'
            ? req.query?.data
            : requestBody?.data;

    let data = explicitData;

    if (
        typeof explicitData === 'string'
    ) {
        try {
            data = JSON.parse(explicitData);
        } catch {
            data = explicitData;
        }
    }

    if (
        data === undefined ||
        data === null ||
        data === ''
    ) {
        data =
            req.method === 'GET'
                ? stripRoutingFields(req.query)
                : stripRoutingFields(requestBody);
    }

    console.log(
        'SafeRoute widget proxy:',
        req.method,
        widgetUrl
    );

    try {
        const api = await getSafeRouteApi();
        const result = await api.widgets.widgetApi(
            widgetUrl,
            req.method === 'GET' ? 'GET' : 'POST',
            data || {},
            {
                token: SAFEROUTE_TOKEN,
                shopId: SAFEROUTE_SHOP_ID
            },
            getSafeRouteClientIp(req)
        );

        const normalizedWidgetUrl =
            String(widgetUrl || '')
                .toLowerCase()
                .split('?')[0];

        if (
            rtSession &&
            /(?:^|\/)widgets\/save-order$/.test(normalizedWidgetUrl)
        ) {
            rememberSafeRouteWidgetSelection(
                rtSession,
                {
                    rtSession,
                    widgetUrl,
                    request: data || {},
                    response: result
                }
            );

            console.log(
                'SafeRoute save-order captured:',
                JSON.stringify({ rtSession })
            );
        }

        // widgetApi может возвращать готовый HTML/JS/CSS как строку.
        // Нельзя оборачивать такую строку через res.json(): браузер тогда
        // получает "\\n" и кавычки и показывает исходник вместо виджета.
        if (Buffer.isBuffer(result)) {
            return res
                .status(200)
                .type('application/octet-stream')
                .send(result);
        }

        if (typeof result === 'string') {
            const trimmed = result.trimStart();
            const normalizedUrl =
                String(widgetUrl || '')
                    .toLowerCase()
                    .split('?')[0];

            if (
                /^<!doctype\s+html/i.test(trimmed) ||
                /^<html[\s>]/i.test(trimmed)
            ) {
                res.set({
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
                    'Pragma': 'no-cache',
                    'Expires': '0',
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Disposition': 'inline'
                });

                return res
                    .status(200)
                    .send(Buffer.from(result, 'utf8'));
            }

            if (normalizedUrl.endsWith('.js')) {
                return res
                    .status(200)
                    .type('application/javascript')
                    .send(result);
            }

            if (normalizedUrl.endsWith('.css')) {
                return res
                    .status(200)
                    .type('text/css')
                    .send(result);
            }

            if (
                trimmed.startsWith('{') ||
                trimmed.startsWith('[')
            ) {
                return res
                    .status(200)
                    .type('application/json')
                    .send(result);
            }

            return res
                .status(200)
                .type('text/plain')
                .send(result);
        }

        return res.status(200).json(result);
    } catch (error) {
        console.error(
            'SafeRoute widget proxy error:',
            widgetUrl,
            error?.response?.data ||
            error?.message ||
            error
        );

        return res.status(502).json({
            status: 'server_error',
            error: 'SafeRoute request failed'
        });
    }
}

app.all('/api/saferoute/widget', safeRouteWidgetProxy);
app.all('/api/saferoute/widget/*', safeRouteWidgetProxy);

app.get('/api/yookassa/health', async (req, res) => {
    if (!YOOKASSA_SHOP_ID || !YOOKASSA_SECRET_KEY) {
        return res.status(503).json({
            ok: false,
            configured: false
        });
    }

    try {
        const response = await axios.get(
            'https://api.yookassa.ru/v3/me',
            {
                auth: {
                    username: YOOKASSA_SHOP_ID,
                    password: YOOKASSA_SECRET_KEY
                },
                timeout: 12000
            }
        );

        const data = response?.data || {};

        return res.json({
            ok: true,
            configured: true,
            status: data.status || null,
            test: data.test === true,
            fiscalizationEnabled:
                data.fiscalization_enabled === true,
            paymentMethods:
                Array.isArray(data.payment_methods)
                    ? data.payment_methods
                    : []
        });
    } catch (error) {
        console.error(
            'YooKassa health error:',
            error.response?.data ||
            error.message
        );

        return res.status(
            error.response?.status || 502
        ).json({
            ok: false,
            configured: true,
            statusCode:
                error.response?.status || null,
            code:
                error.response?.data?.code || null,
            description:
                error.response?.data?.description ||
                'YooKassa health check failed'
        });
    }
});

app.get('/api/health', (req, res) => {
    // Основной контур доставки — SafeRoute. CDEK оставлен только
    // как legacy-код для истории ранее созданных отправлений.
    res.json({
        ok: true,
        service: 'rhino-api',
        shippingProvider: 'saferoute',
        safeRouteConfigured: isSafeRouteConfigured(),
        safeRouteShopId: SAFEROUTE_SHOP_ID || null,
        legacyCdekActive: false,
        bitrixConfigured: isBitrixConfigured(),
        bitrixCategoryId: BITRIX_CATEGORY_ID,
        bitrixStageNew: BITRIX_STAGE_NEW,
        bitrixStagePaid: BITRIX_STAGE_PAID,
        bitrixProductsCached: bitrixProductIdCache.size,
        bitrixPromoTracking: bitrixPromoFieldsReady,
        bitrixOrderFieldsReady: bitrixOrderFieldsReady,
        launchNotifyConfigured: Boolean(
            TELEGRAM_BOT_TOKEN &&
            TELEGRAM_CHAT_ID
        ),
        launchNotifyMode: 'telegram_only',
        launchNotifyTelegramConfigured: Boolean(
            TELEGRAM_BOT_TOKEN &&
            TELEGRAM_CHAT_ID
        ),
        orderTelegramNotificationsConfigured: Boolean(
            TELEGRAM_BOT_TOKEN &&
            TELEGRAM_CHAT_ID
        ),
        ycpAccessTokenConfigured: Boolean(
            YCP_ACCESS_TOKEN
        ),
        ycpApiTokenConfigured: Boolean(
            YCP_API_TOKEN
        ),
        ycpWarehouseId:
            YCP_WAREHOUSE_ID,
        ycpDefaultStock:
            YCP_DEFAULT_STOCK,
        ycpProducts:
            YCP_PRODUCTS.length,
        yookassaConfigured: Boolean(
            YOOKASSA_SHOP_ID &&
            YOOKASSA_SECRET_KEY
        ),
        yookassaShopIdMasked:
            YOOKASSA_SHOP_ID
                ? `***${String(YOOKASSA_SHOP_ID).slice(-4)}`
                : null,
        yookassaShopIdLength:
            YOOKASSA_SHOP_ID.length,
        yookassaSecretKeyLength:
            YOOKASSA_SECRET_KEY.length
    });
});

// ============================================================
// ПРЕДЗАПУСК 01.10.2026 — EMAIL-УВЕДОМЛЕНИЯ
// ============================================================

const launchNotifyRecent = new Map();
const LAUNCH_NOTIFY_TTL =
    5 * 60 * 1000;

function normalizeLaunchEmail(value) {
    return String(value || '')
        .trim()
        .toLowerCase();
}

function isValidLaunchEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/
        .test(value);
}

function cleanupLaunchNotifyRecent() {
    const now = Date.now();

    for (
        const [key, timestamp]
        of launchNotifyRecent.entries()
    ) {
        if (
            now - timestamp >
            LAUNCH_NOTIFY_TTL
        ) {
            launchNotifyRecent.delete(key);
        }
    }
}

function formatTelegramMoney(value) {
    const amount = Number(value);

    if (!Number.isFinite(amount)) {
        return '—';
    }

    return `${Math.round(amount).toLocaleString('ru-RU')} ₽`;
}

function compactTelegramValue(value, fallback = '—') {
    const text = String(value ?? '')
        .replace(/\s+/g, ' ')
        .trim();

    return text || fallback;
}

function buildTelegramItemsSummary(items) {
    if (!Array.isArray(items) || !items.length) {
        return '—';
    }

    const lines = items
        .slice(0, 12)
        .map((item, index) => {
            const qty =
                Math.max(
                    1,
                    Number(item?.quantity) || 1
                );

            const name =
                compactTelegramValue(
                    item?.name ||
                    item?.productName ||
                    'Товар'
                );

            const flavor =
                compactTelegramValue(
                    item?.flavor,
                    ''
                );

            const price =
                Number(item?.price);

            const parts = [];

            if (flavor) {
                parts.push(flavor);
            }

            if (Number.isFinite(price)) {
                parts.push(
                    `${formatTelegramMoney(price)} × ${qty}`
                );
            } else {
                parts.push(`× ${qty}`);
            }

            return `${index + 1}. ${name} — ${parts.join(' · ')}`;
        });

    if (items.length > 12) {
        lines.push(
            `…ещё ${items.length - 12} поз.`
        );
    }

    return lines.join('\n');
}

// RTN partnership applications
const PARTNER_AMBASSADOR_CHAT_ID = normalizeEnvValue(process.env.PARTNER_AMBASSADOR_CHAT_ID || TELEGRAM_CHAT_ID);
const BITRIX_WHOLESALE_CATEGORY_ID = Number(process.env.BITRIX_WHOLESALE_CATEGORY_ID ?? -1);

function checkRussianInn(value) {
 const v=String(value||'').replace(/\D/g,'');
 const digit=(weights)=>weights.reduce((sum,weight,index)=>sum+weight*Number(v[index]),0)%11%10;
 if(v.length===10)return digit([2,4,10,3,5,9,4,6,8])===Number(v[9]);
 if(v.length===12)return digit([7,2,4,10,3,5,9,4,6,8])===Number(v[10])&&digit([3,7,2,4,10,3,5,9,4,6,8])===Number(v[11]);
 return false;
}
async function findPartnerByInn(inn) {
 const token=normalizeEnvValue(process.env.DADATA_TOKEN || '');
 if(!token) return { configured:false, found:false };
 const {data}=await axios.post('https://suggestions.dadata.ru/suggestions/api/4_1/rs/findById/party',{query:inn,count:1},{
  headers:{Authorization:'Token '+token,'Content-Type':'application/json'},timeout:9000
 });
 const item=data?.suggestions?.[0];if(!item)return {configured:true,found:false};
 return {configured:true,found:true,company:{
  name:String(item.data?.name?.short_with_opf||item.value||'').slice(0,250),
  fullName:String(item.data?.name?.full_with_opf||item.value||'').slice(0,300),
  inn:String(item.data?.inn||inn),kpp:String(item.data?.kpp||''),
  ogrn:String(item.data?.ogrn||''),address:String(item.data?.address?.unrestricted_value||'').slice(0,400),
  status:String(item.data?.state?.status||''),
  type:String(item.data?.type||'')
 }};
}
app.get('/api/partners/company/:inn',async(req,res)=>{
 const inn=String(req.params.inn||'').replace(/\D/g,'');
 if(!checkRussianInn(inn))return res.status(400).json({error:'Некорректный ИНН'});
 try {const result=await findPartnerByInn(inn);if(!result.configured)return res.status(503).json({error:'Автозаполнение пока не настроено'});
 return res.json(result);}
 catch(e){console.error('Partner INN lookup:',e.message);return res.status(502).json({error:'Сервис проверки ИНН временно недоступен'});}
});
async function createSellerCrmEntities({name,phone,email,organization,inn,companyData,categoryId}) {
 // Reuse by legal identifier instead of creating duplicate companies.
 const existingReq=await bitrixCall('crm.requisite.list',{filter:{RQ_INN:inn},select:['ID','ENTITY_TYPE_ID','ENTITY_ID','RQ_INN']});
 let req=(Array.isArray(existingReq)?existingReq:[]).find(x=>Number(x.ENTITY_TYPE_ID)===4);
 let companyId=req?Number(req.ENTITY_ID):0;
 if(!companyId){
  companyId=Number(await bitrixCall('crm.company.add',{fields:{
   TITLE:companyData?.name||organization,PHONE:[{VALUE:phone,VALUE_TYPE:'WORK'}],
   EMAIL:[{VALUE:email,VALUE_TYPE:'WORK'}],COMPANY_TYPE:'CUSTOMER'
  }}));
  const presets=await bitrixCall('crm.requisite.preset.list',{filter:{},select:['ID','NAME']});
  const preset=(Array.isArray(presets)?presets:[]).find(x=>/организац|юр|company|ип|предпринимат/i.test(String(x.NAME||'')))||(Array.isArray(presets)?presets:[])[0];
  if(!preset)throw Error('Не найден пресет реквизитов Bitrix24');
  await bitrixCall('crm.requisite.add',{fields:{
   ENTITY_TYPE_ID:4,ENTITY_ID:companyId,PRESET_ID:Number(preset.ID),NAME:'Реквизиты по ИНН '+inn,
   RQ_INN:inn,RQ_KPP:companyData?.kpp||'',RQ_OGRN:companyData?.ogrn||'',
   RQ_COMPANY_NAME:companyData?.name||organization,
   RQ_COMPANY_FULL_NAME:companyData?.fullName||organization,ACTIVE:'Y'
  }});
 }
 const names=name.trim().split(/\s+/);
 const contactId=Number(await bitrixCall('crm.contact.add',{fields:{
  NAME:names[1]||names[0],LAST_NAME:names.length>1?names[0]:'',
  SECOND_NAME:names.slice(2).join(' '),
  PHONE:[{VALUE:phone,VALUE_TYPE:'WORK'}],EMAIL:[{VALUE:email,VALUE_TYPE:'WORK'}],
  COMPANY_ID:companyId
 }}));
 const dealId=Number(await bitrixCall('crm.deal.add',{fields:{
  TITLE:'RTN ОПТ — '+(companyData?.name||organization),CATEGORY_ID:categoryId,
  COMPANY_ID:companyId,CONTACT_ID:contactId,
  COMMENTS:['Заявка продавца rtn.pro/partners','ФИО: '+name,'ИНН: '+inn,
   'Организация: '+organization,'Телефон: '+phone,'Email: '+email].join('\n'),
  SOURCE_ID:'WEB',SOURCE_DESCRIPTION:'rtn.pro/partners',OPENED:'Y'
 }}));
 return {dealId,companyId,contactId};
}

app.post('/api/partners/apply', async (req, res) => {
    const body = req.body || {};
    const clean = (key, max = 250) => String(body[key] || '').trim().slice(0, max);
    const type = clean('type', 30);
    const name = clean('name');
    const phone = clean('phone', 40);
    const email = clean('email', 254);
    if (!['ambassador', 'seller'].includes(type) || name.length < 3 ||
        !(phone.replace(/\D/g, '').length >= 10 && phone.replace(/\D/g, '').length <= 15) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Проверьте обязательные поля' });
    }
    try {
        if (type === 'ambassador') {
            const socials = clean('socials', 1000);
            if (!socials) return res.status(400).json({ error: 'Укажите социальные сети' });
            if (!TELEGRAM_BOT_TOKEN || !PARTNER_AMBASSADOR_CHAT_ID) {
                return res.status(503).json({ error: 'Канал приёма заявок пока не настроен' });
            }
            await axios.post('https://api.telegram.org/bot' + TELEGRAM_BOT_TOKEN + '/sendMessage', {
                chat_id: PARTNER_AMBASSADOR_CHAT_ID,
                text: ['🤝 RTN — кандидат в амбассадоры', 'ФИО: ' + name, 'Телефон: ' + phone,
                    'Email: ' + email, 'Соцсети: ' + socials].join('\n').slice(0, 3900)
            }, { timeout: 10000 });
        } else {
            const organization = clean('organization');
            const inn = clean('inn', 12);
            if (!organization || !/^(\d{10}|\d{12})$/.test(inn)) {
                return res.status(400).json({ error: 'Укажите ИП/ООО и корректный ИНН' });
            }
            if (!isBitrixConfigured()) {
                return res.status(503).json({ error: 'Bitrix24 не подключён' });
            }
            let wholesaleCategoryId = BITRIX_WHOLESALE_CATEGORY_ID;
            if (!Number.isInteger(wholesaleCategoryId) || wholesaleCategoryId < 0) {
                const result = await bitrixCall('crm.dealcategory.list', {});
                const categories = Array.isArray(result) ? result :
                    Array.isArray(result?.result) ? result.result : [];
                const wholesale = categories.find(item => String(item.NAME || '').trim().toUpperCase() === 'ОПТ');
                if (!wholesale) {
                    return res.status(503).json({ error: 'Воронка ОПТ не найдена в Bitrix24' });
                }
                wholesaleCategoryId = Number(wholesale.ID);
            }
            const checked=checkRussianInn(inn);
            if(!checked)return res.status(400).json({error:'Некорректный ИНН'});
            const found=await findPartnerByInn(inn);
            if(found.found&&found.company.status&&found.company.status!=='ACTIVE'){
                return res.status(400).json({error:'Компания имеет неактивный статус по данным реестра'});
            }
            const created=await createSellerCrmEntities({
                name,phone,email,organization,inn,
                companyData:found.company||null,categoryId:wholesaleCategoryId
            });
            return res.json({ok:true,dealId:created.dealId});
        }
        return res.json({ ok: true });
    } catch (error) {
        console.error('Partner application delivery:', error.response?.data || error.message);
        return res.status(502).json({ error: 'Не удалось передать заявку. Попробуйте позже.' });
    }
});

async function sendTelegramText(text) {
    if (
        !TELEGRAM_BOT_TOKEN ||
        !TELEGRAM_CHAT_ID
    ) {
        throw new Error(
            'Telegram не настроен: нужны TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID'
        );
    }

    await axios.post(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
            chat_id:
                TELEGRAM_CHAT_ID,

            text:
                String(text || '')
                    .slice(0, 3900),

            disable_web_page_preview:
                true
        },
        {
            timeout:
                10000
        }
    );
}

// Public customer support: only an explicit handoff posts to our private operations Telegram chat.
installSiteSupport(app,{
    sendMessage: sendTelegramText,
    chatConfigured: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID)
});

// 1C exchange alerts use the existing RTN Telegram chat.
async function notifyOneCExchange(message, silent) {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
    try {
        await axios.post(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
            chat_id: TELEGRAM_CHAT_ID,
            text: String(message).slice(0, 3000),
            disable_notification: Boolean(silent),
            disable_web_page_preview: true
        }, { timeout: 10000 });
    } catch (error) {
        console.error('1C Telegram notification failed:', error.message);
    }
}

async function sendOrderAttemptToTelegram({
    amount,
    items,
    customer,
    delivery,
    orderId,
    promoCode,
    comment
}) {
    const deliveryAddress =
        compactTelegramValue(
            delivery?.address ||
            delivery?.city
        );

    const text = [
        '🛒 RTN.PRO — ПОПЫТКА ЗАКАЗА',
        '',
        `Заказ: ${compactTelegramValue(orderId)}`,
        `Сумма: ${formatTelegramMoney(amount)}`,
        `Имя: ${compactTelegramValue(customer?.name)}`,
        `Телефон: ${compactTelegramValue(customer?.phone)}`,
        `Email: ${compactTelegramValue(customer?.email)}`,
        `Получение: ${compactTelegramValue(delivery?.method)}`,
        `Адрес: ${deliveryAddress}`,
        `Промокод: ${normalizePromoCode(promoCode) || 'НЕТ'}`,
        comment
            ? `Комментарий: ${compactTelegramValue(comment)}`
            : null,
        '',
        'Товары:',
        buildTelegramItemsSummary(items)
    ]
        .filter(Boolean)
        .join('\n');

    await sendTelegramText(text);
}

const paidTelegramNotifications =
    new Map();

const PAID_TELEGRAM_TTL =
    24 * 60 * 60 * 1000;

function cleanupPaidTelegramNotifications() {
    const now = Date.now();

    for (
        const [paymentId, timestamp]
        of paidTelegramNotifications.entries()
    ) {
        if (
            now - timestamp >
            PAID_TELEGRAM_TTL
        ) {
            paidTelegramNotifications.delete(
                paymentId
            );
        }
    }
}

async function sendPaidOrderToTelegram(payment) {
    const paymentId =
        compactTelegramValue(
            payment?.id
        );

    cleanupPaidTelegramNotifications();

    if (
        paymentId !== '—' &&
        paidTelegramNotifications.has(
            paymentId
        )
    ) {
        return false;
    }

    const metadata =
        payment?.metadata || {};

    const localOrder =
        readOrders().find(order =>
            (
                metadata.orderId &&
                String(order?.orderId || '') ===
                    String(metadata.orderId)
            ) ||
            (
                payment?.id &&
                String(order?.paymentId || '') ===
                    String(payment.id)
            )
        ) || null;

    const localDelivery =
        localOrder?.delivery || {};

    const deliveryAddress = [
        localDelivery.city ||
            metadata.deliveryCity,
        localDelivery.address ||
            metadata.deliveryAddress
    ]
        .filter(Boolean)
        .join(', ');

    const deliveryPrice =
        Math.max(
            0,
            Number(
                localDelivery.price ||
                0
            )
        );

    const text = [
        '✅ RTN.PRO — ЗАКАЗ ОПЛАЧЕН',
        '',
        `Заказ: ${compactTelegramValue(metadata.orderId || localOrder?.orderId)}`,
        `Платёж: ${paymentId}`,
        `Сумма: ${formatTelegramMoney(payment?.amount?.value)}`,
        `Имя: ${compactTelegramValue(localOrder?.customer?.name || metadata.customerName)}`,
        `Телефон: ${compactTelegramValue(localOrder?.customer?.phone || metadata.customerPhone)}`,
        `Email: ${compactTelegramValue(localOrder?.customer?.email || metadata.customerEmail)}`,
        `Получение: ${compactTelegramValue(localDelivery.method || metadata.deliveryMethod)}`,
        `Служба: ${compactTelegramValue(localDelivery.company || '—')}`,
        `Стоимость доставки: ${deliveryPrice > 0 ? formatTelegramMoney(deliveryPrice) : '0 ₽'}`,
        `Адрес: ${compactTelegramValue(deliveryAddress)}`,
        `Отгрузка: ${compactTelegramValue(
            [
                localDelivery.originStore ||
                    RTN_FULFILLMENT_STORE,
                localDelivery.originCity ||
                    RTN_FULFILLMENT_CITY
            ]
                .filter(Boolean)
                .join(' · ')
        )}`,
        `Промокод: ${normalizePromoCode(localOrder?.promoCode || metadata.promoCode) || 'НЕТ'}`,
        '',
        'Статус ЮKassa: ОПЛАЧЕН ✓'
    ].join('\n');

    await sendTelegramText(text);

    if (paymentId !== '—') {
        paidTelegramNotifications.set(
            paymentId,
            Date.now()
        );
    }

    return true;
}

async function sendLaunchNotifyToTelegram({
    email,
    source
}) {
    if (
        !TELEGRAM_BOT_TOKEN ||
        !TELEGRAM_CHAT_ID
    ) {
        throw new Error(
            'Telegram не настроен: нужны TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID'
        );
    }

    const text = [
        '🦏 RTN.PRO — новая подписка на старт продаж',
        '',
        `Email: ${email}`,
        'Старт: 01.10.2026 00:00 МСК',
        `Источник: ${source || 'preloader rtn.pro'}`
    ].join('\n');

    await sendTelegramText(text);
}

app.post(
    '/api/launch-notify',
    async (req, res) => {
        const email =
            normalizeLaunchEmail(
                req.body?.email
            );

        const source =
            String(
                req.body?.source ||
                'preloader rtn.pro'
            ).trim();

        if (!isValidLaunchEmail(email)) {
            return res
                .status(400)
                .json({
                    ok: false,
                    error:
                        'Укажите корректный email'
                });
        }

        cleanupLaunchNotifyRecent();

        const ip =
            String(
                req.headers[
                    'x-forwarded-for'
                ] ||
                req.socket?.remoteAddress ||
                ''
            )
                .split(',')[0]
                .trim();

        const dedupeKey =
            `${email}|${ip}`;

        const recentAt =
            launchNotifyRecent.get(
                dedupeKey
            );

        if (
            recentAt &&
            Date.now() - recentAt <
            LAUNCH_NOTIFY_TTL
        ) {
            return res.json({
                ok: true,
                duplicate: true,
                telegramSent: true
            });
        }

        try {
            await sendLaunchNotifyToTelegram({
                email,
                source
            });

            launchNotifyRecent.set(
                dedupeKey,
                Date.now()
            );

            console.log(
                `RTN launch notify sent to Telegram: ${email}`
            );

            return res.json({
                ok: true,
                telegramSent: true,
                mode: 'telegram_only'
            });

        } catch (error) {
            console.error(
                'RTN launch notify Telegram error:',
                error.response?.data ||
                error.message
            );

            return res
                .status(503)
                .json({
                    ok: false,
                    error:
                        'Не удалось отправить уведомление в Telegram. Проверьте TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID.'
                });
        }
    }
);

// ============================================================
// ПЛЁНОШНАЯ — ЛИДЫ С САЙТА
// ============================================================

const PLENOSHNAYA_ALLOWED_ORIGINS = new Set([
    'https://plenoshnaya.ru',
    'https://www.plenoshnaya.ru'
]);

function cleanPlenoshnayaLeadValue(value, max = 1000) {
    return String(value ?? '')
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
}

function isPlenoshnayaOriginAllowed(req) {
    const origin = String(req.get('origin') || '')
        .trim()
        .replace(/\/$/, '');

    // No Origin is allowed for server-side/manual diagnostics.
    return !origin || PLENOSHNAYA_ALLOWED_ORIGINS.has(origin);
}

const PLENOSHNAYA_IDENTITY_TTL_MS =
    365 * 24 * 60 * 60 * 1000;

const plenoshnayaIdentifyRecent =
    new Map();

function plenoshnayaIdentityKey() {
    if (!PLENOSHNAYA_IDENTITY_SECRET) {
        return null;
    }

    return crypto
        .createHash('sha256')
        .update(
            PLENOSHNAYA_IDENTITY_SECRET,
            'utf8'
        )
        .digest();
}

function sealPlenoshnayaIdentity(payload = {}) {
    const key =
        plenoshnayaIdentityKey();

    if (!key) {
        return '';
    }

    const iv =
        crypto.randomBytes(12);

    const cipher =
        crypto.createCipheriv(
            'aes-256-gcm',
            key,
            iv
        );

    const data =
        Buffer.from(
            JSON.stringify({
                v: 1,
                createdAt:
                    Date.now(),
                name:
                    cleanPlenoshnayaLeadValue(
                        payload.name,
                        160
                    ),
                phone:
                    cleanPlenoshnayaLeadValue(
                        payload.phone,
                        80
                    ),
                email:
                    cleanPlenoshnayaLeadValue(
                        payload.email,
                        254
                    )
            }),
            'utf8'
        );

    const encrypted =
        Buffer.concat([
            cipher.update(data),
            cipher.final()
        ]);

    const tag =
        cipher.getAuthTag();

    return [
        iv.toString('base64url'),
        tag.toString('base64url'),
        encrypted.toString('base64url')
    ].join('.');
}

function openPlenoshnayaIdentity(token) {
    const key =
        plenoshnayaIdentityKey();

    if (
        !key ||
        !token
    ) {
        return null;
    }

    try {
        const parts =
            String(token)
                .split('.');

        if (parts.length !== 3) {
            return null;
        }

        const iv =
            Buffer.from(
                parts[0],
                'base64url'
            );

        const tag =
            Buffer.from(
                parts[1],
                'base64url'
            );

        const encrypted =
            Buffer.from(
                parts[2],
                'base64url'
            );

        const decipher =
            crypto.createDecipheriv(
                'aes-256-gcm',
                key,
                iv
            );

        decipher.setAuthTag(tag);

        const decoded =
            Buffer.concat([
                decipher.update(encrypted),
                decipher.final()
            ])
                .toString('utf8');

        const identity =
            JSON.parse(decoded);

        if (
            !identity ||
            identity.v !== 1 ||
            !identity.createdAt ||
            Date.now() -
                Number(identity.createdAt) >
                PLENOSHNAYA_IDENTITY_TTL_MS
        ) {
            return null;
        }

        return {
            name:
                cleanPlenoshnayaLeadValue(
                    identity.name,
                    160
                ),
            phone:
                cleanPlenoshnayaLeadValue(
                    identity.phone,
                    80
                ),
            email:
                cleanPlenoshnayaLeadValue(
                    identity.email,
                    254
                )
        };

    } catch (error) {
        return null;
    }
}

function cleanupPlenoshnayaIdentifyRecent() {
    const now =
        Date.now();

    for (
        const [key, timestamp]
        of plenoshnayaIdentifyRecent.entries()
    ) {
        if (
            now - timestamp >
            6 * 60 * 60 * 1000
        ) {
            plenoshnayaIdentifyRecent.delete(key);
        }
    }
}

const PLENOSHNAYA_IP_CACHE_TTL_MS =
    6 * 60 * 60 * 1000;

const plenoshnayaIpCache =
    new Map();

function isPublicIpForLookup(ip) {
    const value =
        String(ip || '')
            .trim()
            .replace(/^::ffff:/, '');

    if (!value) {
        return false;
    }

    if (
        value === '::1' ||
        value === '127.0.0.1' ||
        /^10\./.test(value) ||
        /^192\.168\./.test(value) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(value) ||
        /^169\.254\./.test(value) ||
        /^fc/i.test(value) ||
        /^fd/i.test(value) ||
        /^fe80:/i.test(value)
    ) {
        return false;
    }

    return true;
}

async function getPlenoshnayaIpInfo(ip) {
    const cleanIp =
        String(ip || '')
            .trim()
            .replace(/^::ffff:/, '');

    if (!isPublicIpForLookup(cleanIp)) {
        return null;
    }

    const cached =
        plenoshnayaIpCache.get(cleanIp);

    if (
        cached &&
        Date.now() - cached.savedAt <
            PLENOSHNAYA_IP_CACHE_TTL_MS
    ) {
        return cached.data;
    }

    try {
        const response =
            await axios.get(
                `https://ipapi.co/${encodeURIComponent(cleanIp)}/json/`,
                {
                    timeout: 1800,
                    headers: {
                        Accept: 'application/json',
                        'User-Agent':
                            'Plenoshnaya/1.0'
                    }
                }
            );

        const data =
            response.data || {};

        if (
            data.error ||
            !data.ip
        ) {
            return null;
        }

        const normalized = {
            city:
                cleanPlenoshnayaLeadValue(
                    data.city,
                    120
                ),
            region:
                cleanPlenoshnayaLeadValue(
                    data.region,
                    160
                ),
            country:
                cleanPlenoshnayaLeadValue(
                    data.country_name ||
                    data.country_code ||
                    data.country,
                    120
                ),
            countryCode:
                cleanPlenoshnayaLeadValue(
                    data.country_code ||
                    data.country,
                    20
                ),
            timezone:
                cleanPlenoshnayaLeadValue(
                    data.timezone,
                    120
                ),
            asn:
                cleanPlenoshnayaLeadValue(
                    data.asn,
                    80
                ),
            org:
                cleanPlenoshnayaLeadValue(
                    data.org,
                    200
                )
        };

        if (
            plenoshnayaIpCache.size >
            1000
        ) {
            const oldestKey =
                plenoshnayaIpCache
                    .keys()
                    .next()
                    .value;

            if (oldestKey) {
                plenoshnayaIpCache.delete(
                    oldestKey
                );
            }
        }

        plenoshnayaIpCache.set(
            cleanIp,
            {
                savedAt:
                    Date.now(),
                data:
                    normalized
            }
        );

        return normalized;

    } catch (error) {
        console.warn(
            'Plenoshnaya IP lookup skipped:',
            error.response?.status ||
            error.code ||
            error.message
        );

        return null;
    }
}

// ============================================================
// ПЛЁНОШНАЯ — LIVE-КАРТОЧКА ВИЗИТА В TELEGRAM
// ============================================================

const PLENOSHNAYA_VISIT_CARD_TTL_MS =
    12 * 60 * 60 * 1000;

const PLENOSHNAYA_VISIT_INACTIVE_MS =
    75 * 1000;

const plenoshnayaVisitCards =
    new Map();

function cleanupPlenoshnayaVisitCards() {
    const now =
        Date.now();

    for (
        const [key, card]
        of plenoshnayaVisitCards.entries()
    ) {
        if (
            !card ||
            now - Number(card.lastSeenAt || card.startedAt || 0) >
                PLENOSHNAYA_VISIT_CARD_TTL_MS
        ) {
            if (card?.inactivityTimer) {
                clearTimeout(
                    card.inactivityTimer
                );
            }
            if (card?.editTimer) {
                clearTimeout(card.editTimer);
            }

            plenoshnayaVisitCards.delete(key);
        }
    }
}

function formatPlenoshnayaMoscowTime(value) {
    try {
        return new Intl.DateTimeFormat(
            'ru-RU',
            {
                timeZone: 'Europe/Moscow',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false
            }
        ).format(
            new Date(value || Date.now())
        );
    } catch (error) {
        return new Date(
            value || Date.now()
        ).toISOString().slice(11, 19);
    }
}

function formatPlenoshnayaVisitDuration(startedAt, lastSeenAt) {
    const seconds =
        Math.max(
            0,
            Math.round(
                (
                    Number(lastSeenAt || Date.now()) -
                    Number(startedAt || Date.now())
                ) / 1000
            )
        );

    const minutes =
        Math.floor(seconds / 60);

    const rest =
        seconds % 60;

    if (minutes >= 60) {
        const hours =
            Math.floor(minutes / 60);

        const minuteRest =
            minutes % 60;

        return `${hours} ч ${minuteRest} мин`;
    }

    if (minutes > 0) {
        return `${minutes} мин ${rest} сек`;
    }

    return `${rest} сек`;
}

function shortPlenoshnayaVisitId(value) {
    const clean =
        cleanPlenoshnayaLeadValue(
            value,
            120
        );

    if (!clean) {
        return '—';
    }

    return clean
        .replace(/[^a-z0-9]/gi, '')
        .slice(-8)
        .toUpperCase() || clean.slice(-8);
}

function getPlenoshnayaVisitCardKey(payload = {}) {
    const sessionId =
        cleanPlenoshnayaLeadValue(
            payload.sessionId ||
            payload.session_id,
            120
        );

    if (sessionId) {
        return `session:${sessionId}`;
    }

    const visitorId =
        cleanPlenoshnayaLeadValue(
            payload.visitorId ||
            payload.visitor_id,
            120
        );

    if (visitorId) {
        return `visitor:${visitorId}`;
    }

    const visitorIp =
        cleanPlenoshnayaLeadValue(
            payload.visitorIp ||
            payload.visitor_ip,
            120
        );

    if (visitorIp) {
        return `ip:${visitorIp}`;
    }

    return '';
}

function buildPlenoshnayaVisitEventLabel(
    eventType,
    payload = {}
) {
    const pageTitle =
        cleanPlenoshnayaLeadValue(
            payload.pageTitle ||
            payload.page_title,
            120
        );

    const page =
        cleanPlenoshnayaLeadValue(
            payload.page,
            220
        );

    const placement =
        cleanPlenoshnayaLeadValue(
            payload.placement,
            120
        );

    const calculatorSelection =
        cleanPlenoshnayaLeadValue(
            payload.calculatorSelection ||
            payload.calculator_selection,
            260
        );

    const labels = {
        visit_start:
            'зашёл на сайт',
        page_view:
            `открыл: ${pageTitle || page || 'страницу'}`,
        visit_end:
            'завершил визит',
        form_open:
            `открыл форму записи${placement ? ` · ${placement}` : ''}`,
        phone_click:
            'нажал на телефон',
        whatsapp_click:
            'открыл WhatsApp',
        telegram_click:
            'открыл Telegram',
        yclients_open:
            'перешёл в онлайн-запись YCLIENTS',
        contact_share:
            'поделился контактами',
        consent_accept:
            'принял cookies',
        consent_necessary:
            'оставил только необходимые cookies',
        calculator_action:
            calculatorSelection
                ? `калькулятор: ${calculatorSelection}`
                : 'изменил расчёт в калькуляторе'
    };

    return cleanPlenoshnayaLeadValue(
        labels[eventType] || eventType,
        320
    );
}

async function callPlenoshnayaTelegram(
    method,
    payload
) {
    if (
        !PLENOSHNAYA_TG_BOT_TOKEN ||
        !PLENOSHNAYA_TG_CHAT_ID
    ) {
        throw new Error(
            'Plenoshnaya Telegram is not configured'
        );
    }

    const response =
        await axios.post(
            `https://api.telegram.org/bot${PLENOSHNAYA_TG_BOT_TOKEN}/${method}`,
            payload,
            {
                timeout:
                    10000
            }
        );

    if (!response.data?.ok) {
        throw new Error(
            response.data?.description ||
            'Telegram returned ok=false'
        );
    }

    return response.data.result;
}

function escapePlenoshnayaHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function getPlenoshnayaVisitStatus(card) {
    if (card.hasYclientsBooking) {
        return '✅ ЗАПИСАН В YCLIENTS';
    }

    if (card.yclientsIntent) {
        return '🟡 ПЕРЕШЁЛ В YCLIENTS';
    }

    if (card.hasLead && card.ended) {
        return '🔥 ЗАЯВКА · ВИЗИТ ЗАВЕРШЁН';
    }

    if (card.hasLead) {
        return '🔥 ЗАЯВКА';
    }

    if (card.ended) {
        return '⚫ ВИЗИТ ЗАВЕРШЁН';
    }

    return '🟢 НА САЙТЕ';
}

function getPlenoshnayaManagerSource(card) {
    const source =
        [
            card.utmSource,
            card.utmMedium
        ]
            .filter(Boolean)
            .join(' / ');

    if (source) {
        return source;
    }

    if (card.referrer) {
        try {
            return new URL(
                card.referrer
            ).hostname.replace(/^www\./, '');
        } catch (error) {}
    }

    return 'Прямой заход';
}

function buildPlenoshnayaVisitDetailsToken(key) {
    if (!PLENOSHNAYA_IDENTITY_SECRET) {
        return '';
    }

    const encoded =
        Buffer.from(
            String(key),
            'utf8'
        ).toString('base64url');

    const signature =
        crypto
            .createHmac(
                'sha256',
                PLENOSHNAYA_IDENTITY_SECRET
            )
            .update(encoded)
            .digest('base64url')
            .slice(0, 32);

    return `${encoded}.${signature}`;
}

function parsePlenoshnayaVisitDetailsToken(token) {
    if (
        !PLENOSHNAYA_IDENTITY_SECRET ||
        !token
    ) {
        return '';
    }

    const parts =
        String(token).split('.');

    if (parts.length !== 2) {
        return '';
    }

    const [
        encoded,
        suppliedSignature
    ] = parts;

    const expectedSignature =
        crypto
            .createHmac(
                'sha256',
                PLENOSHNAYA_IDENTITY_SECRET
            )
            .update(encoded)
            .digest('base64url')
            .slice(0, 32);

    const supplied =
        Buffer.from(
            suppliedSignature,
            'utf8'
        );

    const expected =
        Buffer.from(
            expectedSignature,
            'utf8'
        );

    if (
        supplied.length !== expected.length ||
        !crypto.timingSafeEqual(
            supplied,
            expected
        )
    ) {
        return '';
    }

    try {
        return Buffer.from(
            encoded,
            'base64url'
        ).toString('utf8');
    } catch (error) {
        return '';
    }
}

function getPlenoshnayaVisitDetailsUrl(card) {
    const token =
        buildPlenoshnayaVisitDetailsToken(
            card.key
        );

    if (!token) {
        return '';
    }

    return `${PUBLIC_API_URL}/api/plenoshnaya/visit-details?t=${encodeURIComponent(token)}`;
}

function buildPlenoshnayaVisitReplyMarkup(card) {
    const url =
        getPlenoshnayaVisitDetailsUrl(
            card
        );

    if (!url) {
        return undefined;
    }

    return {
        inline_keyboard: [
            [
                {
                    text: 'Подробнее',
                    url
                }
            ]
        ]
    };
}

function getPlenoshnayaVisitTraffic(card = {}) {
    const extractParam = (url, name) => {
        const query = (String(url || '').split('?')[1] || '').split('#')[0];
        const match = new RegExp('(?:^|&)' + name + '=([^&]*)', 'i').exec(query);

        if (!match) {
            return '';
        }

        try {
            return decodeURIComponent(match[1].replace(/\+/g, ' ')).trim();
        } catch (error) {
            return match[1].trim();
        }
    };

    const param = (name) =>
        extractParam(card.firstPage || card.page, name) ||
        extractParam(card.page, name);

    const medium = String(card.utmMedium || param('utm_medium') || '')
        .trim()
        .toLowerCase();

    const paidMedium =
        /^(cpc|ppc|cpm|cpa|cpl|cpv|paid|paid[-_ ]?(search|social|ads?)|display|banner|retargeting|remarketing|target|performance|max|yandex[-_ ]?direct)$/i.test(medium);

    const adClick =
        Boolean(card.yclid) ||
        ['yclid', 'gclid', 'gbraid', 'wbraid', 'msclkid'].some(
            name => Boolean(param(name))
        );

    const referrer = String(card.firstReferrer || card.referrer || '');
    const referrerHost = (
        referrer.match(/^https?:\/\/([^\/?#:]+)/i)?.[1] || ''
    ).toLowerCase().replace(/^www\./, '');

    const searchReferrer =
        /(^|\.)(yandex\.[a-z.]+|google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com|rambler\.ru|search\.mail\.ru)$/.test(referrerHost);

    const referrerKeyword = searchReferrer
        ? ['text', 'query', 'q', 'p'].map(
            name => extractParam(referrer, name)
        ).find(Boolean) || ''
        : '';

    let type = 'не определён';

    if (paidMedium || adClick) {
        type = 'платный';
    } else if (/^(organic|seo|natural|organic[-_ ]search)$/i.test(medium) || searchReferrer) {
        type = 'органический';
    } else if (/^(referral|referrer)$/i.test(medium) ||
        (referrerHost && !/(^|\.)plenoshnaya\.ru$/.test(referrerHost))) {
        type = 'переход с сайта';
    } else if (!medium && !card.utmSource && !param('utm_source') && !referrerHost) {
        type = 'прямой';
    }

    const keyword = [
        card.utmTerm,
        param('utm_term'),
        card.adPhrase,
        param('ad_phrase'),
        card.searchPhrase,
        param('search_phrase'),
        referrerKeyword
    ]
        .map(value => String(value || '').trim())
        .find(value =>
            value &&
            !/^\{[a-z_][a-z0-9_]*\}$/i.test(value) &&
            !/^(not set|not provided|none|undefined|null)$/i.test(value)
        ) || (
            type === 'органический'
                ? 'не передан поисковиком'
                : type === 'платный'
                    ? 'не указан в метках'
                    : '—'
        );

    return {
        type,
        keyword: keyword.slice(0, 160)
    };
}

function buildPlenoshnayaVisitCardText(card) {
    const shortId =
        shortPlenoshnayaVisitId(
            card.sessionId ||
            card.visitorId ||
            card.key
        );

    const status =
        getPlenoshnayaVisitStatus(
            card
        );

    const source =
        getPlenoshnayaManagerSource(
            card
        );

    const traffic =
        getPlenoshnayaVisitTraffic(card);

    const page =
        card.pageTitle ||
        card.service ||
        'Сайт Плёношной';

    const duration =
        formatPlenoshnayaVisitDuration(
            card.startedAt,
            card.lastSeenAt
        );

    const compactCalculator =
        cleanPlenoshnayaLeadValue(
            card.calculatorSelection,
            280
        );

    const lines = [
        `${status} · #${shortId}`,
        page,
        '',
        `📣 ${source}`,
        `🚦 Трафик: ${traffic.type}`,
        `🔎 Ключ: ${traffic.keyword}`,
        `⏱ ${duration}${card.pageCount ? ` · ${card.pageCount} стр.` : ''}`,
        card.visitCount && Number(card.visitCount) > 1
            ? `🔁 Посещение №${card.visitCount}`
            : null,
        card.hasYclientsBooking && card.yclientsDate
            ? `📅 ${card.yclientsDate}`
            : null,
        card.hasYclientsBooking && card.yclientsService
            ? `🚘 ${card.yclientsService}`
            : (
                card.hasLead && card.service
                    ? `🚘 ${card.service}`
                    : null
            ),
        card.hasYclientsBooking && card.yclientsCost
            ? `💰 ${card.yclientsCost}`
            : null,
        card.name
            ? `👤 ${card.name}`
            : null,
        card.phone
            ? `📞 ${card.phone}`
            : null,
        compactCalculator
            ? `🧮 ${compactCalculator}`
            : null
    ];

    return lines
        .filter(
            value =>
                value !== null &&
                value !== undefined
        )
        .join('\n')
        .slice(0, 1200);
}

function buildPlenoshnayaVisitDetailsHtml(card) {
    const status =
        getPlenoshnayaVisitStatus(
            card
        );

    const source =
        getPlenoshnayaManagerSource(
            card
        );

    const location =
        [
            card.city,
            card.region,
            card.country
        ]
            .filter(Boolean)
            .join(', ');

    const rows = [
        ['Статус', status],
        ['Визит', shortPlenoshnayaVisitId(card.sessionId || card.visitorId || card.key)],
        ['Начало', formatPlenoshnayaMoscowTime(card.startedAt)],
        ['Последняя активность', formatPlenoshnayaMoscowTime(card.lastSeenAt)],
        ['Время на сайте', formatPlenoshnayaVisitDuration(card.startedAt, card.lastSeenAt)],
        ['Визит пользователя', card.visitCount],
        ['Страниц в сессии', card.pageCount],
        ['Текущая страница', card.pageTitle || card.page],
        ['URL', card.page],
        ['Источник', source],
        ['UTM source', card.utmSource],
        ['UTM medium', card.utmMedium],
        ['UTM campaign', card.utmCampaign],
        ['UTM content', card.utmContent],
        ['UTM term', card.utmTerm],
        ['Поисковая фраза', card.searchPhrase],
        ['Рекламная фраза', card.adPhrase],
        ['yclid', card.yclid],
        ['Referrer', card.referrer],
        ['Первая страница', card.firstPage],
        ['Первый referrer', card.firstReferrer],
        ['Маршрут', card.pageHistory],
        ['Калькулятор', card.calculatorSelection],
        ['Имя', card.name],
        ['Телефон', card.phone],
        ['Услуга', card.service],
        ['YCLIENTS запись', card.yclientsRecordId],
        ['YCLIENTS дата', card.yclientsDate],
        ['YCLIENTS услуга', card.yclientsService],
        ['YCLIENTS стоимость', card.yclientsCost],
        ['YCLIENTS мастер', card.yclientsStaff],
        ['Метрика ClientID', card.metrikaClientId],
        ['Visitor ID', card.visitorId],
        ['Session ID', card.sessionId],
        ['IP', card.visitorIp],
        ['Гео по сети', location],
        ['Устройство', card.device],
        ['Модель', card.deviceModel],
        ['ОС / платформа', card.platformVersion],
        ['Браузер', card.browser],
        ['Версии браузера', card.browserVersions],
        ['Язык', card.language],
        ['Часовой пояс', card.timezone],
        ['Экран', card.screen],
        ['Viewport', card.viewport],
        ['Pixel ratio', card.devicePixelRatio],
        ['Touch points', card.touchPoints],
        ['Color depth', card.colorDepth],
        ['Ориентация', card.orientation],
        ['Тема', card.darkMode],
        ['Reduced motion', card.reducedMotion],
        ['Cookies enabled', card.cookiesEnabled],
        ['DNT', card.dnt],
        ['GPC', card.gpc],
        ['CPU / ядра', card.cpu],
        ['Память', card.memory],
        ['Соединение', card.connection],
        ['User-Agent', card.userAgent],
        ['Accept-Language', card.acceptLanguage],
        ['Client platform', card.clientPlatform],
        ['Client hints', card.clientHints],
        ['Country header', card.countryHeader]
    ]
        .filter(
            ([, value]) =>
                value !== null &&
                value !== undefined &&
                String(value).trim() !== ''
        )
        .map(
            ([label, value]) =>
                `<div class="row"><div class="label">${escapePlenoshnayaHtml(label)}</div><div class="value">${escapePlenoshnayaHtml(value)}</div></div>`
        )
        .join('');

    const events =
        (Array.isArray(card.events)
            ? card.events
            : [])
            .map(
                event =>
                    `<div class="event"><span>${escapePlenoshnayaHtml(event.time)}</span><b>${escapePlenoshnayaHtml(event.label)}</b></div>`
            )
            .join('');

    const refresh =
        card.ended
            ? ''
            : '<meta http-equiv="refresh" content="10">';

    return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
${refresh}
<title>Визит Плёношной</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#080808;color:#fff;font-family:Arial,sans-serif}.wrap{max-width:900px;margin:0 auto;padding:24px 16px 60px}.top{padding:22px;border:1px solid #252525;border-radius:16px;background:#0d0d0d;margin-bottom:14px}.status{font-size:22px;font-weight:700;margin-bottom:8px}.sub{color:#999;font-size:13px}.card{border:1px solid #252525;border-radius:16px;background:#0d0d0d;overflow:hidden;margin-top:14px}.title{padding:16px 18px;border-bottom:1px solid #252525;color:#efb321;font-size:12px;text-transform:uppercase;letter-spacing:1px}.row{display:grid;grid-template-columns:190px 1fr;gap:18px;padding:12px 18px;border-bottom:1px solid #1d1d1d}.row:last-child{border-bottom:0}.label{color:#777;font-size:12px}.value{font-size:14px;word-break:break-word}.event{display:grid;grid-template-columns:90px 1fr;gap:12px;padding:11px 18px;border-bottom:1px solid #1d1d1d}.event:last-child{border-bottom:0}.event span{color:#777;font-size:12px}.event b{font-size:14px;font-weight:400}@media(max-width:600px){.row{grid-template-columns:1fr;gap:5px}.event{grid-template-columns:72px 1fr}.status{font-size:19px}}
</style>
</head>
<body>
<div class="wrap">
<div class="top">
<div class="status">${escapePlenoshnayaHtml(status)}</div>
<div class="sub">Техническая карточка визита · обновляется автоматически, пока пользователь на сайте</div>
</div>
<div class="card"><div class="title">Данные визита</div>${rows}</div>
<div class="card"><div class="title">Действия пользователя</div>${events || '<div class="row"><div class="value">Пока нет действий</div></div>'}</div>
</div>
</body>
</html>`;
}

async function editPlenoshnayaVisitTelegramCard(card) {
    if (!card?.messageId) {
        return false;
    }

    try {
        await callPlenoshnayaTelegram(
            'editMessageText',
            {
                chat_id:
                    PLENOSHNAYA_TG_CHAT_ID,
                message_id:
                    card.messageId,
                text:
                    buildPlenoshnayaVisitCardText(
                        card
                    ),
                disable_web_page_preview:
                    true,
                reply_markup:
                    buildPlenoshnayaVisitReplyMarkup(
                        card
                    )
            }
        );

        return true;
    } catch (error) {
        const description =
            String(
                error.response?.data?.description ||
                error.message ||
                ''
            );

        if (
            /message is not modified/i
                .test(description)
        ) {
            return true;
        }

        console.warn(
            'Plenoshnaya live card edit skipped:',
            description
        );

        return false;
    }
}

// Coalesce rapid page events to avoid Telegram's per-chat edit rate limits.
const PLENOSHNAYA_VISIT_EDIT_MIN_INTERVAL_MS = 6000;
const PLENOSHNAYA_VISIT_EDIT_CHAT_GAP_MS = 1800;
let plenoshnayaNextVisitEditAt = 0;

function queuePlenoshnayaVisitTelegramEdit(card, minDelayMs = 0) {
    if (!card?.messageId || card.editTimer) {
        return;
    }

    const now = Date.now();
    const scheduledAt = Math.max(
        now + 750,
        now + Math.max(0, Number(minDelayMs) || 0),
        Number(card.lastTelegramEditAt || 0) + PLENOSHNAYA_VISIT_EDIT_MIN_INTERVAL_MS,
        plenoshnayaNextVisitEditAt
    );

    plenoshnayaNextVisitEditAt =
        scheduledAt + PLENOSHNAYA_VISIT_EDIT_CHAT_GAP_MS;

    card.editTimer = setTimeout(async () => {
        card.editTimer = null;

        if (!card.messageId) {
            return;
        }

        card.lastTelegramEditAt = Date.now();
        const success = await editPlenoshnayaVisitTelegramCard(card);

        if (success) {
            card.editRetryCount = 0;
        } else if (Number(card.editRetryCount || 0) < 3) {
            card.editRetryCount = Number(card.editRetryCount || 0) + 1;
            queuePlenoshnayaVisitTelegramEdit(
                card,
                Math.min(30000, 5000 * 2 ** (card.editRetryCount - 1))
            );
        }
    }, Math.max(0, scheduledAt - now));
}

function schedulePlenoshnayaVisitAutoEnd(
    key,
    card
) {
    if (card?.inactivityTimer) {
        clearTimeout(
            card.inactivityTimer
        );
        card.inactivityTimer = null;
    }

    if (!card || card.ended) {
        return;
    }

    card.inactivityTimer =
        setTimeout(
            async () => {
                const current =
                    plenoshnayaVisitCards.get(
                        key
                    );

                if (
                    !current ||
                    current.ended
                ) {
                    return;
                }

                current.ended = true;
                current.inactivityTimer = null;

                const now =
                    Date.now();

                const previous =
                    current.events[
                        current.events.length - 1
                    ];

                if (
                    !previous ||
                    previous.label !==
                        'визит завершён по отсутствию активности'
                ) {
                    current.events.push({
                        at: now,
                        time:
                            formatPlenoshnayaMoscowTime(
                                now
                            ),
                        label:
                            'визит завершён по отсутствию активности'
                    });

                    if (
                        current.events.length >
                        20
                    ) {
                        current.events =
                            current.events.slice(
                                -20
                            );
                    }
                }

                plenoshnayaVisitCards.set(
                    key,
                    current
                );

                queuePlenoshnayaVisitTelegramEdit(
                    current
                );
            },
            PLENOSHNAYA_VISIT_INACTIVE_MS
        );
}

async function upsertPlenoshnayaVisitCard(
    payload = {}
) {
    const key =
        getPlenoshnayaVisitCardKey(
            payload
        );

    if (!key) {
        return {
            updated: false,
            reason: 'no_visit_key'
        };
    }

    cleanupPlenoshnayaVisitCards();

    const now =
        Date.now();

    let card =
        plenoshnayaVisitCards.get(key);

    if (!card) {
        card = {
            key,
            messageId: null,
            creatingPromise: null,
            inactivityTimer: null,
            startedAt: now,
            lastSeenAt: now,
            events: [],
            hasLead: false,
            ended: false
        };

        // Сразу кладём карточку в Map ДО первого await.
        // Иначе несколько стартовых событий одного визита
        // (consent_accept / visit_start / page_view / ClientID)
        // успевают одновременно создать несколько Telegram-сообщений.
        plenoshnayaVisitCards.set(
            key,
            card
        );
    }

    const assign = (
        field,
        value
    ) => {
        const clean =
            cleanPlenoshnayaLeadValue(
                value,
                field === 'pageHistory' ||
                field === 'calculatorSelection'
                    ? 1400
                    : 1000
            );

        if (clean) {
            card[field] = clean;
        }
    };

    assign(
        'sessionId',
        payload.sessionId ||
        payload.session_id
    );

    assign(
        'visitorId',
        payload.visitorId ||
        payload.visitor_id
    );

    assign(
        'visitCount',
        payload.visitCount ||
        payload.visit_count
    );

    assign(
        'page',
        payload.page
    );

    assign(
        'pageTitle',
        payload.pageTitle ||
        payload.page_title
    );

    assign(
        'referrer',
        payload.referrer
    );

    assign(
        'utmSource',
        payload.utmSource ||
        payload.utm_source
    );

    assign(
        'utmMedium',
        payload.utmMedium ||
        payload.utm_medium
    );

    assign(
        'utmCampaign',
        payload.utmCampaign ||
        payload.utm_campaign
    );

    assign(
        'utmContent',
        payload.utmContent ||
        payload.utm_content
    );

    assign(
        'utmTerm',
        payload.utmTerm ||
        payload.utm_term
    );

    assign(
        'adPhrase',
        payload.adPhrase ||
        payload.ad_phrase
    );

    assign(
        'searchPhrase',
        payload.searchPhrase ||
        payload.search_phrase
    );

    assign(
        'yclid',
        payload.yclid
    );

    assign(
        'metrikaClientId',
        payload.metrikaClientId ||
        payload.metrika_client_id ||
        payload.client_id
    );

    assign(
        'device',
        payload.device
    );

    assign(
        'browser',
        payload.browser
    );

    assign(
        'language',
        payload.language
    );

    assign(
        'timezone',
        payload.timezone
    );

    assign(
        'screen',
        payload.screen
    );

    assign(
        'viewport',
        payload.viewport
    );

    assign(
        'devicePixelRatio',
        payload.devicePixelRatio ||
        payload.device_pixel_ratio
    );

    assign(
        'touchPoints',
        payload.touchPoints ||
        payload.touch_points
    );

    assign(
        'colorDepth',
        payload.colorDepth ||
        payload.color_depth
    );

    assign(
        'orientation',
        payload.orientation
    );

    assign(
        'darkMode',
        payload.darkMode ||
        payload.dark_mode
    );

    assign(
        'reducedMotion',
        payload.reducedMotion ||
        payload.reduced_motion
    );

    assign(
        'cookiesEnabled',
        payload.cookiesEnabled ||
        payload.cookies_enabled
    );

    assign(
        'dnt',
        payload.dnt
    );

    assign(
        'gpc',
        payload.gpc
    );

    assign(
        'deviceModel',
        payload.deviceModel ||
        payload.device_model
    );

    assign(
        'platformVersion',
        payload.platformVersion ||
        payload.platform_version
    );

    assign(
        'browserVersions',
        payload.browserVersions ||
        payload.browser_versions
    );

    assign(
        'cpu',
        payload.cpu
    );

    assign(
        'memory',
        payload.memory
    );

    assign(
        'connection',
        payload.connection
    );

    assign(
        'firstPage',
        payload.firstPage ||
        payload.first_page
    );

    assign(
        'firstReferrer',
        payload.firstReferrer ||
        payload.first_referrer
    );

    assign(
        'visitorIp',
        payload.visitorIp ||
        payload.visitor_ip
    );

    assign(
        'countryHeader',
        payload.countryHeader ||
        payload.country_header
    );

    assign(
        'clientPlatform',
        payload.clientPlatform ||
        payload.client_platform
    );

    assign(
        'clientHints',
        payload.clientHints ||
        payload.client_hints
    );

    assign(
        'acceptLanguage',
        payload.acceptLanguage ||
        payload.accept_language
    );

    assign(
        'userAgent',
        payload.userAgent ||
        payload.user_agent
    );

    assign(
        'pageCount',
        payload.pageCount ||
        payload.page_count
    );

    assign(
        'pageHistory',
        payload.pageHistory ||
        payload.page_history
    );

    assign(
        'calculatorSelection',
        payload.calculatorSelection ||
        payload.calculator_selection
    );

    assign(
        'name',
        payload.name
    );

    assign(
        'phone',
        payload.phone
    );

    assign(
        'service',
        payload.service
    );

    const ipInfo =
        payload.ipInfo ||
        payload.ip_info ||
        null;

    if (ipInfo) {
        assign(
            'city',
            ipInfo.city
        );
        assign(
            'region',
            ipInfo.region
        );
        assign(
            'country',
            ipInfo.country
        );
    }

    card.lastSeenAt =
        now;

    const eventType =
        cleanPlenoshnayaLeadValue(
            payload.eventType ||
            payload.event_type ||
            payload.type,
            80
        );

    if (eventType === 'visit_end') {
        card.ended = true;

        if (card.inactivityTimer) {
            clearTimeout(
                card.inactivityTimer
            );
            card.inactivityTimer = null;
        }
    } else if (eventType) {
        // Любая новая активность, включая heartbeat,
        // возвращает карточку в состояние "на сайте".
        card.ended = false;
    }

    if (
        payload.hasLead === true ||
        payload.has_lead === true ||
        eventType === 'lead'
    ) {
        card.hasLead = true;
    }

    if (eventType === 'yclients_open') {
        card.yclientsIntent = true;
        card.yclientsIntentAt = now;
    }

    if (
        eventType &&
        eventType !== 'visit_end'
    ) {
        schedulePlenoshnayaVisitAutoEnd(
            key,
            card
        );
    }

    if (
        eventType &&
        eventType !== 'heartbeat'
    ) {
        const label =
            cleanPlenoshnayaLeadValue(
                payload.eventLabel ||
                payload.event_label,
                320
            ) ||
            buildPlenoshnayaVisitEventLabel(
                eventType,
                payload
            );

        if (label) {
            const previous =
                card.events[
                    card.events.length - 1
                ];

            if (
                !previous ||
                previous.label !== label ||
                now - previous.at > 2500
            ) {
                card.events.push({
                    at: now,
                    time:
                        formatPlenoshnayaMoscowTime(
                            now
                        ),
                    label
                });
            }

            if (card.events.length > 20) {
                card.events =
                    card.events.slice(-20);
            }
        }
    }

    if (card.messageId) {
        queuePlenoshnayaVisitTelegramEdit(card);
        plenoshnayaVisitCards.set(key, card);

        return {
            updated: true,
            created: false,
            messageId: card.messageId
        };
    }

    // Concurrent first events share one send; edits are batched afterwards.
    if (!card.messageId && card.creatingPromise) {
        try {
            await card.creatingPromise;
        } catch (error) {
            // Do not start multiple new sends for the same failed first message.
            return {
                updated: false,
                created: false,
                reason: 'telegram_creation_failed'
            };
        }

        if (card.messageId) {
            queuePlenoshnayaVisitTelegramEdit(card);
            plenoshnayaVisitCards.set(key, card);

            return {
                updated: true,
                created: false,
                messageId: card.messageId
            };
        }
    }

    const createPromise =
        callPlenoshnayaTelegram(
            'sendMessage',
            {
                chat_id:
                    PLENOSHNAYA_TG_CHAT_ID,
                text:
                    buildPlenoshnayaVisitCardText(
                        card
                    ),
                disable_web_page_preview:
                    true,
                disable_notification:
                    true,
                reply_markup:
                    buildPlenoshnayaVisitReplyMarkup(
                        card
                    )
            }
        );

    card.creatingPromise =
        createPromise;

    plenoshnayaVisitCards.set(
        key,
        card
    );

    try {
        const result =
            await createPromise;

        card.messageId =
            result?.message_id ||
            null;
        if (card.messageId) {
            card.lastTelegramEditAt = Date.now();
        }
    } finally {
        card.creatingPromise =
            null;
    }

    plenoshnayaVisitCards.set(
        key,
        card
    );

    return {
        updated: true,
        created: true,
        messageId:
            card.messageId
    };
}

// ============================================================
// ПЛЁНОШНАЯ — YCLIENTS WEBHOOK: РЕАЛЬНЫЕ ОНЛАЙН-ЗАПИСИ
// ============================================================

const PLENOSHNAYA_YCLIENTS_DEDUPE_TTL_MS =
    48 * 60 * 60 * 1000;

const PLENOSHNAYA_YCLIENTS_INTENT_TTL_MS =
    90 * 60 * 1000;

const plenoshnayaYclientsRecent =
    new Map();

const plenoshnayaYclientsIntents =
    new Map();

function normalizePlenoshnayaMatchText(value) {
    return cleanPlenoshnayaLeadValue(
        value,
        2000
    )
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^a-zа-я0-9]+/gi, ' ')
        .trim();
}

function getPlenoshnayaMatchTokens(value) {
    const stop =
        new Set([
            'для',
            'или',
            'и',
            'на',
            'по',
            'авто',
            'автомобиля',
            'услуга',
            'пленка',
            'пленкой',
            'класс'
        ]);

    return new Set(
        normalizePlenoshnayaMatchText(
            value
        )
            .split(/\s+/)
            .filter(
                token =>
                    token.length >= 3 &&
                    !stop.has(token)
            )
    );
}

function cleanupPlenoshnayaYclientsIntents() {
    const now =
        Date.now();

    for (
        const [key, intent]
        of plenoshnayaYclientsIntents.entries()
    ) {
        if (
            !intent ||
            now - Number(intent.createdAt || 0) >
                PLENOSHNAYA_YCLIENTS_INTENT_TTL_MS
        ) {
            plenoshnayaYclientsIntents.delete(
                key
            );
        }
    }
}

function rememberPlenoshnayaYclientsIntent(
    payload = {}
) {
    const key =
        getPlenoshnayaVisitCardKey(
            payload
        );

    if (!key) {
        return null;
    }

    cleanupPlenoshnayaYclientsIntents();

    const intent = {
        key,
        createdAt:
            Date.now(),
        calculatorSelection:
            cleanPlenoshnayaLeadValue(
                payload.calculatorSelection ||
                payload.calculator_selection,
                1400
            ),
        page:
            cleanPlenoshnayaLeadValue(
                payload.page,
                1000
            ),
        pageTitle:
            cleanPlenoshnayaLeadValue(
                payload.pageTitle ||
                payload.page_title,
                300
            ),
        linkText:
            cleanPlenoshnayaLeadValue(
                payload.linkText ||
                payload.link_text,
                600
            ),
        phone:
            cleanPlenoshnayaLeadValue(
                payload.phone,
                80
            ),
        name:
            cleanPlenoshnayaLeadValue(
                payload.name,
                160
            )
    };

    plenoshnayaYclientsIntents.set(
        key,
        intent
    );

    return intent;
}

function getPlenoshnayaPhoneDigits(value) {
    return String(value || '')
        .replace(/\D/g, '')
        .replace(/^8(?=\d{10}$)/, '7');
}

function scorePlenoshnayaYclientsIntent(
    intent,
    card,
    booking
) {
    let score = 0;

    const intentPhone =
        getPlenoshnayaPhoneDigits(
            intent.phone ||
            card?.phone
        );

    const bookingPhone =
        getPlenoshnayaPhoneDigits(
            booking.phone
        );

    if (
        intentPhone &&
        bookingPhone &&
        intentPhone === bookingPhone
    ) {
        score += 100;
    }

    const bookingText =
        booking.services
            .map(
                service =>
                    service.title ||
                    service.id
            )
            .filter(Boolean)
            .join(' ');

    const intentText =
        [
            intent.calculatorSelection,
            card?.calculatorSelection,
            card?.service,
            intent.pageTitle
        ]
            .filter(Boolean)
            .join(' ');

    const bookingTokens =
        getPlenoshnayaMatchTokens(
            bookingText
        );

    const intentTokens =
        getPlenoshnayaMatchTokens(
            intentText
        );

    let overlap = 0;

    for (const token of bookingTokens) {
        if (intentTokens.has(token)) {
            overlap += 1;
        }
    }

    score +=
        Math.min(
            48,
            overlap * 8
        );

    const age =
        Date.now() -
        Number(intent.createdAt || 0);

    if (age <= 10 * 60 * 1000) {
        score += 20;
    } else if (age <= 30 * 60 * 1000) {
        score += 12;
    } else if (
        age <=
        PLENOSHNAYA_YCLIENTS_INTENT_TTL_MS
    ) {
        score += 5;
    }

    return score;
}

async function linkPlenoshnayaYclientsBookingToVisit(
    payload = {}
) {
    cleanupPlenoshnayaYclientsIntents();

    const record =
        getPlenoshnayaYclientsRecord(
            payload
        );

    if (record.online === false) {
        return {
            linked: false,
            reason: 'not_online_record'
        };
    }

    const client =
        getPlenoshnayaYclientsClient(
            record,
            payload
        );

    const services =
        getPlenoshnayaYclientsServices(
            record,
            payload
        );

    const staff =
        getPlenoshnayaYclientsStaff(
            record,
            payload
        );

    const recordId =
        cleanPlenoshnayaLeadValue(
            payload.resource_id ||
            record.record_id ||
            record.id ||
            payload.record_id,
            100
        );

    const date =
        formatPlenoshnayaYclientsDate(
            record.datetime ||
            record.date ||
            payload.datetime ||
            payload.date
        );

    const serviceTitle =
        services
            .map(
                service =>
                    service.title ||
                    (
                        service.id
                            ? `Услуга #${service.id}`
                            : ''
                    )
            )
            .filter(Boolean)
            .join(' + ');

    const totalCost =
        services.reduce(
            (sum, service) =>
                sum +
                (
                    Number.isFinite(
                        service.cost
                    )
                        ? service.cost
                        : 0
                ),
            0
        );

    const booking = {
        phone:
            client.phone,
        services
    };

    const candidates = [];

    for (
        const [key, intent]
        of plenoshnayaYclientsIntents.entries()
    ) {
        const card =
            plenoshnayaVisitCards.get(
                key
            );

        if (!card) {
            continue;
        }

        candidates.push({
            key,
            intent,
            card,
            score:
                scorePlenoshnayaYclientsIntent(
                    intent,
                    card,
                    booking
                )
        });
    }

    candidates.sort(
        (a, b) =>
            b.score - a.score ||
            Number(b.intent.createdAt) -
                Number(a.intent.createdAt)
    );

    if (!candidates.length) {
        return {
            linked: false,
            reason: 'no_recent_intent'
        };
    }

    const best =
        candidates[0];

    const second =
        candidates[1];

    const bestAge =
        Date.now() -
        Number(
            best.intent.createdAt ||
            0
        );

    const confident =
        best.score >= 60 ||
        (
            candidates.length === 1 &&
            bestAge <= 20 * 60 * 1000
        ) ||
        (
            best.score >= 30 &&
            (
                !second ||
                best.score - second.score >= 20
            )
        );

    if (!confident) {
        console.warn(
            'Plenoshnaya YCLIENTS visit link skipped: ambiguous candidates',
            candidates
                .slice(0, 3)
                .map(
                    item => ({
                        key:
                            item.key,
                        score:
                            item.score
                    })
                )
        );

        return {
            linked: false,
            reason: 'ambiguous'
        };
    }

    const card =
        best.card;

    card.hasYclientsBooking =
        true;
    card.yclientsIntent =
        false;

    if (recordId) {
        card.yclientsRecordId =
            recordId;
    }

    if (date) {
        card.yclientsDate =
            date;
    }

    if (serviceTitle) {
        card.yclientsService =
            serviceTitle;
    }

    if (totalCost > 0) {
        card.yclientsCost =
            `${new Intl.NumberFormat('ru-RU').format(totalCost)} ₽`;
    }

    if (staff.name || staff.id) {
        card.yclientsStaff =
            staff.name ||
            `#${staff.id}`;
    }

    if (client.name) {
        card.name =
            client.name;
    }

    if (client.phone) {
        card.phone =
            client.phone;
    }

    const now =
        Date.now();

    card.events.push({
        at: now,
        time:
            formatPlenoshnayaMoscowTime(
                now
            ),
        label:
            `✅ записался в YCLIENTS${serviceTitle ? `: ${serviceTitle}` : ''}`
    });

    if (card.events.length > 20) {
        card.events =
            card.events.slice(-20);
    }

    plenoshnayaVisitCards.set(
        best.key,
        card
    );

    plenoshnayaYclientsIntents.delete(
        best.key
    );

    await editPlenoshnayaVisitTelegramCard(
        card
    );

    console.log(
        'Plenoshnaya YCLIENTS booking linked to visit:',
        recordId || 'no-record-id',
        best.key,
        'score',
        best.score
    );

    return {
        linked: true,
        key:
            best.key,
        score:
            best.score
    };
}

function cleanupPlenoshnayaYclientsRecent() {
    const now =
        Date.now();

    for (
        const [key, timestamp]
        of plenoshnayaYclientsRecent.entries()
    ) {
        if (
            now - timestamp >
            PLENOSHNAYA_YCLIENTS_DEDUPE_TTL_MS
        ) {
            plenoshnayaYclientsRecent.delete(
                key
            );
        }
    }
}

function isPlenoshnayaYclientsWebhookAuthorized(req) {
    if (!PLENOSHNAYA_YCLIENTS_WEBHOOK_SECRET) {
        return true;
    }

    const supplied =
        cleanPlenoshnayaLeadValue(
            req.query?.key ||
            req.get('x-yclients-webhook-secret'),
            500
        );

    if (!supplied) {
        return false;
    }

    const expectedBuffer =
        Buffer.from(
            PLENOSHNAYA_YCLIENTS_WEBHOOK_SECRET,
            'utf8'
        );

    const suppliedBuffer =
        Buffer.from(
            supplied,
            'utf8'
        );

    return (
        expectedBuffer.length ===
            suppliedBuffer.length &&
        crypto.timingSafeEqual(
            expectedBuffer,
            suppliedBuffer
        )
    );
}

function getPlenoshnayaYclientsRecord(payload = {}) {
    const data =
        payload?.data;

    if (
        data &&
        typeof data === 'object'
    ) {
        if (
            data.record &&
            typeof data.record === 'object'
        ) {
            return data.record;
        }

        return data;
    }

    if (
        payload?.record &&
        typeof payload.record === 'object'
    ) {
        return payload.record;
    }

    if (
        payload?.resource_data &&
        typeof payload.resource_data === 'object'
    ) {
        return payload.resource_data;
    }

    return payload || {};
}

function formatPlenoshnayaYclientsPhone(value) {
    const digits =
        String(value || '')
            .replace(/\D/g, '');

    if (/^7\d{10}$/.test(digits)) {
        return (
            '+' +
            digits[0] +
            ' ' +
            digits.slice(1, 4) +
            ' ' +
            digits.slice(4, 7) +
            '-' +
            digits.slice(7, 9) +
            '-' +
            digits.slice(9, 11)
        );
    }

    return cleanPlenoshnayaLeadValue(
        value,
        80
    );
}

function formatPlenoshnayaYclientsDate(value) {
    const clean =
        cleanPlenoshnayaLeadValue(
            value,
            80
        );

    if (!clean) {
        return '';
    }

    const simpleMatch =
        clean.match(
            /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/
        );

    if (simpleMatch) {
        const months = [
            '',
            'января',
            'февраля',
            'марта',
            'апреля',
            'мая',
            'июня',
            'июля',
            'августа',
            'сентября',
            'октября',
            'ноября',
            'декабря'
        ];

        const day =
            Number(simpleMatch[3]);

        const month =
            months[
                Number(simpleMatch[2])
            ] || simpleMatch[2];

        return (
            `${day} ${month} · ` +
            `${simpleMatch[4]}:${simpleMatch[5]}`
        );
    }

    return clean;
}

function getPlenoshnayaYclientsClient(record = {}, payload = {}) {
    const client =
        (
            record.client &&
            typeof record.client === 'object'
        )
            ? record.client
            : (
                payload.client &&
                typeof payload.client === 'object'
                    ? payload.client
                    : {}
            );

    const name =
        cleanPlenoshnayaLeadValue(
            record.fullname ||
            record.client_name ||
            record.name ||
            client.fullname ||
            client.name ||
            payload.fullname ||
            payload.client_name,
            160
        );

    const phone =
        formatPlenoshnayaYclientsPhone(
            record.phone ||
            record.client_phone ||
            client.phone ||
            payload.phone ||
            payload.client_phone
        );

    return {
        name,
        phone
    };
}

function getPlenoshnayaYclientsServices(record = {}, payload = {}) {
    let services =
        record.services ||
        payload.services ||
        [];

    if (!Array.isArray(services)) {
        services = [services];
    }

    return services
        .filter(Boolean)
        .map(service => {
            if (
                typeof service !== 'object'
            ) {
                return {
                    id:
                        cleanPlenoshnayaLeadValue(
                            service,
                            80
                        ),
                    title: '',
                    cost: null
                };
            }

            const rawCost =
                service.cost ??
                service.price ??
                service.price_min ??
                null;

            const numericCost =
                Number(rawCost);

            return {
                id:
                    cleanPlenoshnayaLeadValue(
                        service.id ||
                        service.service_id,
                        80
                    ),
                title:
                    cleanPlenoshnayaLeadValue(
                        service.title ||
                        service.name,
                        300
                    ),
                cost:
                    Number.isFinite(numericCost)
                        ? numericCost
                        : null
            };
        });
}

function getPlenoshnayaYclientsStaff(record = {}, payload = {}) {
    const staff =
        (
            record.staff &&
            typeof record.staff === 'object'
        )
            ? record.staff
            : (
                payload.staff &&
                typeof payload.staff === 'object'
                    ? payload.staff
                    : {}
            );

    return {
        id:
            cleanPlenoshnayaLeadValue(
                staff.id ||
                record.staff_id ||
                payload.staff_id,
                80
            ),
        name:
            cleanPlenoshnayaLeadValue(
                staff.name ||
                record.staff_name ||
                payload.staff_name,
                160
            )
    };
}

function buildPlenoshnayaYclientsTelegramText(
    payload = {}
) {
    const record =
        getPlenoshnayaYclientsRecord(
            payload
        );

    const recordId =
        cleanPlenoshnayaLeadValue(
            payload.resource_id ||
            record.record_id ||
            record.id ||
            payload.record_id,
            100
        );

    const client =
        getPlenoshnayaYclientsClient(
            record,
            payload
        );

    const services =
        getPlenoshnayaYclientsServices(
            record,
            payload
        );

    const staff =
        getPlenoshnayaYclientsStaff(
            record,
            payload
        );

    const date =
        formatPlenoshnayaYclientsDate(
            record.datetime ||
            record.date ||
            payload.datetime ||
            payload.date
        );

    const comment =
        cleanPlenoshnayaLeadValue(
            record.comment ||
            payload.comment,
            500
        );

    const serviceLines =
        services.length
            ? services.map(service => {
                const title =
                    (
                        service.title ||
                        (
                            service.id
                                ? `Услуга #${service.id}`
                                : 'Услуга'
                        )
                    )
                        .replace(
                            /%\s*\/\s*/g,
                            '% / '
                        );

                return `🚘 ${title}`;
            })
            : ['🚘 Услуга'];

    const totalCost =
        services.reduce(
            (sum, service) =>
                sum +
                (
                    Number.isFinite(
                        service.cost
                    )
                        ? service.cost
                        : 0
                ),
            0
        );

    const lines = [
        '✅ ЗАПИСЬ YCLIENTS',
        date
            ? `📅 ${date}`
            : null,
        '',
        ...serviceLines,
        totalCost > 0
            ? `💰 ${new Intl.NumberFormat('ru-RU').format(totalCost)} ₽`
            : null,
        staff.name
            ? `👨‍🔧 Мастер: ${staff.name}`
            : (
                staff.id
                    ? `👨‍🔧 Мастер #${staff.id}`
                    : null
            ),
        '',
        client.name
            ? `👤 Клиент: ${client.name}`
            : null,
        client.phone
            ? `📞 ${client.phone}`
            : null,
        comment
            ? `💬 Комментарий: ${comment}`
            : null,
        recordId
            ? `№ ${recordId}`
            : null
    ];

    return lines
        .filter(
            value =>
                value !== null &&
                value !== undefined
        )
        .join('\n')
        .slice(0, 3900);
}

async function processPlenoshnayaYclientsWebhook(
    payload = {}
) {
    const record =
        getPlenoshnayaYclientsRecord(
            payload
        );

    const companyId =
        Number(
            payload.company_id ||
            record.company_id ||
            record.company?.id ||
            0
        );

    const resource =
        cleanPlenoshnayaLeadValue(
            payload.resource ||
            payload.resource_type ||
            payload.object_type,
            80
        ).toLowerCase();

    const status =
        cleanPlenoshnayaLeadValue(
            payload.status ||
            payload.action ||
            payload.event,
            80
        ).toLowerCase();

    const recordId =
        cleanPlenoshnayaLeadValue(
            payload.resource_id ||
            record.record_id ||
            record.id ||
            payload.record_id,
            100
        );

    if (
        companyId !==
        PLENOSHNAYA_YCLIENTS_COMPANY_ID
    ) {
        console.warn(
            'Plenoshnaya YCLIENTS webhook ignored: wrong company',
            companyId
        );

        return {
            sent: false,
            reason: 'wrong_company'
        };
    }

    const isRecord =
        !resource ||
        resource === 'record' ||
        resource === 'records';

    const isCreate =
        !status ||
        status === 'create' ||
        status === 'created' ||
        status === 'new';

    if (
        !isRecord ||
        !isCreate
    ) {
        return {
            sent: false,
            reason: 'not_new_record'
        };
    }

    cleanupPlenoshnayaYclientsRecent();

    const dedupeKey =
        [
            companyId,
            resource || 'record',
            status || 'create',
            recordId ||
                cleanPlenoshnayaLeadValue(
                    record.record_hash ||
                    payload.record_hash,
                    120
                )
        ]
            .filter(Boolean)
            .join('|');

    if (
        dedupeKey &&
        plenoshnayaYclientsRecent.has(
            dedupeKey
        )
    ) {
        return {
            sent: false,
            reason: 'duplicate'
        };
    }

    if (dedupeKey) {
        plenoshnayaYclientsRecent.set(
            dedupeKey,
            Date.now()
        );
    }

    try {
        await linkPlenoshnayaYclientsBookingToVisit(
            payload
        );
    } catch (linkError) {
        console.warn(
            'Plenoshnaya YCLIENTS visit link skipped:',
            linkError.response?.data ||
            linkError.message
        );
    }

    const text =
        buildPlenoshnayaYclientsTelegramText(
            payload
        );

    await callPlenoshnayaTelegram(
        'sendMessage',
        {
            chat_id:
                PLENOSHNAYA_TG_CHAT_ID,
            text,
            disable_web_page_preview:
                true
        }
    );

    console.log(
        'Plenoshnaya YCLIENTS booking sent to Telegram:',
        recordId || 'no-record-id'
    );

    return {
        sent: true,
        recordId:
            recordId || null
    };
}

app.post(
    '/api/plenoshnaya/yclients/webhook',
    async (req, res) => {
        if (
            !isPlenoshnayaYclientsWebhookAuthorized(
                req
            )
        ) {
            return res
                .status(403)
                .json({
                    ok: false,
                    error:
                        'Invalid webhook secret'
                });
        }

        const payload =
            (
                req.body &&
                typeof req.body === 'object'
            )
                ? req.body
                : {};

        const events =
            Array.isArray(payload)
                ? payload
                : [payload];

        // Only non-sensitive metadata, never any customer details or full body.
        console.log('YCLIENTS_WEBHOOK_RECEIVED', JSON.stringify({
            contentType: String(req.get('content-type') || '').split(';')[0].slice(0,80),
            bodyType: Array.isArray(req.body) ? 'array' : typeof req.body,
            count: events.length,
            companyMatch: events.some(e => e && Number(e.company_id) === PLENOSHNAYA_YCLIENTS_COMPANY_ID),
            recordEvent: events.some(e => e && String(e.resource || '').toLowerCase() === 'record'),
            actionRecognized: events.some(e => e && ['create','update','delete'].includes(String(e.status || '').toLowerCase()))
        }));

        // The YCLIENTS URL is fixed. Persist accepted record events
        // in the private VPS2 ledger before acknowledging reception.
        // YCLIENTS does not retry failed deliveries.
        const recordEvents = events.filter(event =>
            event &&
            typeof event === 'object' &&
            !Array.isArray(event) &&
            Number(event.company_id) === PLENOSHNAYA_YCLIENTS_COMPANY_ID &&
            String(event.resource || '').toLowerCase() === 'record' &&
            ['create', 'update', 'delete'].includes(String(event.status || '').toLowerCase())
        );

        if (!recordEvents.length) {
            console.warn('YCLIENTS_WEBHOOK_FILTERED', 'no_recognized_record_events');
            return res.status(200).json({ ok: true, accepted: 0 });
        }

        const forwardUrl = String(process.env.PLENOSHNAYA_YCLIENTS_FORWARD_URL || '');
        const forwardKey = String(process.env.PLENOSHNAYA_YCLIENTS_FORWARD_KEY || '');
        if (!forwardUrl.startsWith('https://') || !forwardKey) {
            console.error('YCLIENTS bridge storage not configured');
            return res.status(503).json({ ok: false, error: 'Storage unavailable' });
        }
        try {
            const stored = await axios.post(
                forwardUrl,
                recordEvents,
                { params: { key: forwardKey }, timeout: 8000, maxContentLength: 262144 }
            );
            if (stored.status !== 200 || stored.data?.ok !== true) {
                throw new Error('Storage did not acknowledge webhook');
            }
        } catch (error) {
            console.error('YCLIENTS storage failed:', error.response?.status || error.code || error.message);
            return res.status(503).json({ ok: false, error: 'Storage unavailable' });
        }

        console.log('YCLIENTS_WEBHOOK_STORED', recordEvents.length);
        res.status(200).json({ ok: true, accepted: recordEvents.length });

        // Existing new-record Telegram notifications remain unchanged.
        for (const event of recordEvents) {
            Promise.resolve()
                .then(
                    () =>
                        processPlenoshnayaYclientsWebhook(
                            event
                        )
                )
                .catch(error => {
                    console.error(
                        'Plenoshnaya YCLIENTS webhook processing error:',
                        error.response?.data ||
                        error.message
                    );
                });
        }
    }
);

app.get('/api/plenoshnaya/visit-details', (req, res) => {
    const key =
        parsePlenoshnayaVisitDetailsToken(
            req.query?.t
        );

    if (!key) {
        return res
            .status(403)
            .type('html')
            .send(
                '<!doctype html><meta charset="utf-8"><title>Недоступно</title><body style="background:#080808;color:#fff;font-family:Arial;padding:30px">Ссылка недействительна.</body>'
            );
    }

    const card =
        plenoshnayaVisitCards.get(
            key
        );

    if (!card) {
        return res
            .status(404)
            .type('html')
            .send(
                '<!doctype html><meta charset="utf-8"><title>Визит завершён</title><body style="background:#080808;color:#fff;font-family:Arial;padding:30px">Подробности этого визита уже недоступны. Оперативные карточки хранятся ограниченное время.</body>'
            );
    }

    res.set(
        'Cache-Control',
        'no-store, no-cache, must-revalidate'
    );

    return res
        .type('html')
        .send(
            buildPlenoshnayaVisitDetailsHtml(
                card
            )
        );
});

app.get('/api/plenoshnaya/health', (req, res) => {
    return res.json({
        ok: true,
        service: 'plenoshnaya-leads',
        telegramConfigured: Boolean(
            PLENOSHNAYA_TG_BOT_TOKEN &&
            PLENOSHNAYA_TG_CHAT_ID
        ),
        identityConfigured: Boolean(
            PLENOSHNAYA_IDENTITY_SECRET
        ),
        liveVisitCards:
            plenoshnayaVisitCards.size,
        yclientsCompanyId:
            PLENOSHNAYA_YCLIENTS_COMPANY_ID,
        yclientsWebhookProtected:
            Boolean(
                PLENOSHNAYA_YCLIENTS_WEBHOOK_SECRET
            ),
        yclientsPendingIntents:
            plenoshnayaYclientsIntents.size
    });
});

app.post('/api/plenoshnaya/lead', async (req, res) => {
    if (!isPlenoshnayaOriginAllowed(req)) {
        return res.status(403).json({
            ok: false,
            error: 'Origin not allowed'
        });
    }

    if (
        !PLENOSHNAYA_TG_BOT_TOKEN ||
        !PLENOSHNAYA_TG_CHAT_ID
    ) {
        console.error(
            'Plenoshnaya Telegram is not configured'
        );

        return res.status(503).json({
            ok: false,
            error: 'Telegram is not configured'
        });
    }

    const body = req.body || {};

    // Honeypot: real users never fill this field.
    if (cleanPlenoshnayaLeadValue(body.website, 200)) {
        return res.json({ ok: true });
    }

    const name =
        cleanPlenoshnayaLeadValue(
            body.name,
            160
        );

    const phone =
        cleanPlenoshnayaLeadValue(
            body.phone,
            60
        );

    const phoneDigits =
        phone.replace(/\D/g, '');

    if (
        !name ||
        phoneDigits.length < 10 ||
        phoneDigits.length > 15
    ) {
        return res.status(400).json({
            ok: false,
            error: 'Введите имя и корректный телефон'
        });
    }

    const service =
        cleanPlenoshnayaLeadValue(
            body.service,
            1200
        ) || 'Не указана';

    const page =
        cleanPlenoshnayaLeadValue(
            body.page,
            1000
        );

    const pageTitle =
        cleanPlenoshnayaLeadValue(
            body.page_title ||
            body.pageTitle,
            300
        );

    const referrer =
        cleanPlenoshnayaLeadValue(
            body.referrer,
            1000
        );

    const utmSource =
        cleanPlenoshnayaLeadValue(
            body.utm_source,
            200
        );

    const utmMedium =
        cleanPlenoshnayaLeadValue(
            body.utm_medium,
            200
        );

    const utmCampaign =
        cleanPlenoshnayaLeadValue(
            body.utm_campaign,
            300
        );

    const utmContent =
        cleanPlenoshnayaLeadValue(
            body.utm_content,
            300
        );

    const utmTerm =
        cleanPlenoshnayaLeadValue(
            body.utm_term,
            300
        );

    const searchPhrase =
        cleanPlenoshnayaLeadValue(
            body.search_phrase ||
            body.searchPhrase,
            500
        );

    const adPhrase =
        cleanPlenoshnayaLeadValue(
            body.ad_phrase ||
            body.adPhrase,
            500
        );

    const yclid =
        cleanPlenoshnayaLeadValue(
            body.yclid,
            500
        );

    const leadId =
        cleanPlenoshnayaLeadValue(
            body.lead_id ||
            body.leadId,
            100
        );

    const visitorId =
        cleanPlenoshnayaLeadValue(
            body.visitor_id ||
            body.visitorId,
            120
        );

    const sessionId =
        cleanPlenoshnayaLeadValue(
            body.session_id ||
            body.sessionId,
            120
        );

    const visitCount =
        cleanPlenoshnayaLeadValue(
            body.visit_count ||
            body.visitCount,
            20
        );

    const pageCount =
        cleanPlenoshnayaLeadValue(
            body.page_count ||
            body.pageCount,
            40
        );

    const pageHistory =
        cleanPlenoshnayaLeadValue(
            body.page_history ||
            body.pageHistory,
            1400
        );

    const calculatorSelection =
        cleanPlenoshnayaLeadValue(
            body.calculator_selection ||
            body.calculatorSelection,
            1400
        );

    const metrikaClientId =
        cleanPlenoshnayaLeadValue(
            body.metrika_client_id ||
            body.metrikaClientId ||
            body.client_id,
            120
        );

    const device =
        cleanPlenoshnayaLeadValue(
            body.device,
            240
        );

    const browser =
        cleanPlenoshnayaLeadValue(
            body.browser,
            240
        );

    const forwardedFor =
        cleanPlenoshnayaLeadValue(
            req.get('x-forwarded-for'),
            300
        );

    const visitorIp =
        cleanPlenoshnayaLeadValue(
            forwardedFor
                ? forwardedFor.split(',')[0]
                : req.ip,
            120
        );

    const source =
        [utmSource, utmMedium]
            .filter(Boolean)
            .join(' / ');

    const text = [
        '🔥 ПЛЁНОШНАЯ — НОВАЯ ЗАЯВКА',
        '',
        `👤 Имя: ${name}`,
        `📞 Телефон: ${phone}`,
        `🚘 Услуга: ${service}`,
        '',
        pageTitle
            ? `📄 Страница: ${pageTitle}`
            : null,
        page
            ? `🔗 ${page}`
            : null,
        referrer
            ? `↩️ Referrer: ${referrer}`
            : null,
        source
            ? `📣 Источник: ${source}`
            : null,
        utmCampaign
            ? `🎯 Кампания: ${utmCampaign}`
            : null,
        utmContent
            ? `🧩 UTM content: ${utmContent}`
            : null,
        utmTerm
            ? `🔎 UTM term: ${utmTerm}`
            : null,
        searchPhrase
            ? `🔍 Поисковая фраза: ${searchPhrase}`
            : null,
        adPhrase
            ? `📢 Рекламная фраза: ${adPhrase}`
            : null,
        yclid
            ? `🟡 yclid: ${yclid}`
            : null,
        leadId
            ? `🆔 Lead ID: ${leadId}`
            : null
    ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 3900);

    try {
        const telegramResponse =
            await axios.post(
                `https://api.telegram.org/bot${PLENOSHNAYA_TG_BOT_TOKEN}/sendMessage`,
                {
                    chat_id:
                        PLENOSHNAYA_TG_CHAT_ID,

                    text,

                    disable_web_page_preview:
                        true
                },
                {
                    timeout:
                        10000
                }
            );

        if (!telegramResponse.data?.ok) {
            throw new Error(
                telegramResponse.data?.description ||
                'Telegram returned ok=false'
            );
        }

        console.log(
            `Plenoshnaya lead sent to Telegram: ${phoneDigits.slice(-4)}`
        );

        try {
            const ipInfo =
                await getPlenoshnayaIpInfo(
                    visitorIp
                );

            await upsertPlenoshnayaVisitCard({
                eventType: 'lead',
                eventLabel:
                    `🔥 отправил заявку: ${service}`,
                hasLead: true,
                name,
                phone,
                service,
                visitorId,
                sessionId,
                visitCount,
                pageCount,
                pageHistory,
                calculatorSelection,
                metrikaClientId,
                page,
                pageTitle,
                referrer,
                utmSource,
                utmMedium,
                utmCampaign,
                searchPhrase,
                yclid,
                device,
                browser,
                visitorIp,
                ipInfo
            });
        } catch (visitCardError) {
            console.warn(
                'Plenoshnaya lead visit card update skipped:',
                visitCardError.response?.data ||
                visitCardError.message
            );
        }

        const identityToken =
            sealPlenoshnayaIdentity({
                name,
                phone,
                email:
                    cleanPlenoshnayaLeadValue(
                        body.email,
                        254
                    )
            });

        return res.json({
            ok: true,
            telegramSent: true,
            identityToken:
                identityToken || undefined
        });

    } catch (error) {
        console.error(
            'Plenoshnaya Telegram error:',
            error.response?.data ||
            error.message
        );

        return res.status(502).json({
            ok: false,
            error:
                'Не удалось отправить заявку'
        });
    }
});

// ============================================================
// ПЛЁНОШНАЯ — FIRST-PARTY IDENTITY RESOLUTION
// ============================================================

app.post('/api/plenoshnaya/identify', async (req, res) => {
    if (!isPlenoshnayaOriginAllowed(req)) {
        return res.status(403).json({
            ok: false,
            error: 'Origin not allowed'
        });
    }

    const body =
        req.body || {};

    const identity =
        openPlenoshnayaIdentity(
            cleanPlenoshnayaLeadValue(
                body.identity_token ||
                body.identityToken,
                5000
            )
        );

    if (!identity) {
        return res.json({
            ok: true,
            identified: false
        });
    }

    const visitorId =
        cleanPlenoshnayaLeadValue(
            body.visitor_id ||
            body.visitorId,
            120
        );

    const sessionId =
        cleanPlenoshnayaLeadValue(
            body.session_id ||
            body.sessionId,
            120
        );

    const visitCount =
        cleanPlenoshnayaLeadValue(
            body.visit_count ||
            body.visitCount,
            20
        );

    const page =
        cleanPlenoshnayaLeadValue(
            body.page,
            1000
        );

    const pageTitle =
        cleanPlenoshnayaLeadValue(
            body.page_title ||
            body.pageTitle,
            300
        );

    const referrer =
        cleanPlenoshnayaLeadValue(
            body.referrer,
            1000
        );

    const utmSource =
        cleanPlenoshnayaLeadValue(
            body.utm_source,
            200
        );

    const utmMedium =
        cleanPlenoshnayaLeadValue(
            body.utm_medium,
            200
        );

    const utmCampaign =
        cleanPlenoshnayaLeadValue(
            body.utm_campaign,
            300
        );

    const utmContent =
        cleanPlenoshnayaLeadValue(
            body.utm_content,
            300
        );

    const utmTerm =
        cleanPlenoshnayaLeadValue(
            body.utm_term,
            300
        );

    const searchPhrase =
        cleanPlenoshnayaLeadValue(
            body.search_phrase ||
            body.searchPhrase,
            500
        );

    const adPhrase =
        cleanPlenoshnayaLeadValue(
            body.ad_phrase ||
            body.adPhrase,
            500
        );

    const yclid =
        cleanPlenoshnayaLeadValue(
            body.yclid,
            500
        );

    const device =
        cleanPlenoshnayaLeadValue(
            body.device,
            240
        );

    const browser =
        cleanPlenoshnayaLeadValue(
            body.browser,
            240
        );

    const timezone =
        cleanPlenoshnayaLeadValue(
            body.timezone,
            120
        );

    const screen =
        cleanPlenoshnayaLeadValue(
            body.screen,
            80
        );

    const forwardedFor =
        cleanPlenoshnayaLeadValue(
            req.get('x-forwarded-for'),
            300
        );

    const visitorIp =
        cleanPlenoshnayaLeadValue(
            (
                forwardedFor
                    ? forwardedFor.split(',')[0]
                    : req.ip
            ),
            120
        );

    cleanupPlenoshnayaIdentifyRecent();

    const dedupeKey =
        [
            sessionId ||
                visitorId ||
                visitorIp,
            identity.phone ||
                identity.email ||
                identity.name
        ]
            .filter(Boolean)
            .join('|');

    if (
        dedupeKey &&
        plenoshnayaIdentifyRecent.has(
            dedupeKey
        )
    ) {
        return res.json({
            ok: true,
            identified: true,
            duplicate: true
        });
    }

    const source =
        [utmSource, utmMedium]
            .filter(Boolean)
            .join(' / ');

    const text = [
        '🎯 ПЛЁНОШНАЯ — УЗНАН ПОВТОРНЫЙ ПОСЕТИТЕЛЬ',
        '',
        identity.name
            ? `👤 Имя: ${identity.name}`
            : null,
        identity.phone
            ? `📞 Телефон: ${identity.phone}`
            : null,
        identity.email
            ? `✉️ Email: ${identity.email}`
            : null,
        visitCount
            ? `🔁 Визит: ${visitCount}`
            : null,
        pageTitle
            ? `📄 Страница: ${pageTitle}`
            : null,
        page
            ? `🔗 ${page}`
            : null,
        referrer
            ? `↩️ Referrer: ${referrer}`
            : null,
        source
            ? `📣 Источник: ${source}`
            : null,
        utmCampaign
            ? `🎯 Кампания: ${utmCampaign}`
            : null,
        utmContent
            ? `🧩 UTM content: ${utmContent}`
            : null,
        utmTerm
            ? `🔎 UTM term: ${utmTerm}`
            : null,
        searchPhrase
            ? `🔍 Поисковая фраза: ${searchPhrase}`
            : null,
        adPhrase
            ? `📢 Рекламная фраза: ${adPhrase}`
            : null,
        yclid
            ? `🟡 yclid: ${yclid}`
            : null,
        visitorId
            ? `👣 Visitor ID: ${visitorId}`
            : null,
        sessionId
            ? `🧭 Session ID: ${sessionId}`
            : null,
        visitorIp
            ? `🌐 IP: ${visitorIp}`
            : null,
        device
            ? `📱 Устройство: ${device}`
            : null,
        browser
            ? `🌐 Браузер: ${browser}`
            : null,
        timezone
            ? `🕒 Часовой пояс: ${timezone}`
            : null,
        screen
            ? `🖥 Экран: ${screen}`
            : null
    ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 3900);

    if (
        PLENOSHNAYA_TG_BOT_TOKEN &&
        PLENOSHNAYA_TG_CHAT_ID
    ) {
        try {
            const telegramResponse =
                await axios.post(
                    `https://api.telegram.org/bot${PLENOSHNAYA_TG_BOT_TOKEN}/sendMessage`,
                    {
                        chat_id:
                            PLENOSHNAYA_TG_CHAT_ID,
                        text,
                        disable_web_page_preview:
                            true
                    },
                    {
                        timeout:
                            10000
                    }
                );

            if (!telegramResponse.data?.ok) {
                throw new Error(
                    telegramResponse.data?.description ||
                    'Telegram returned ok=false'
                );
            }

        } catch (error) {
            console.error(
                'Plenoshnaya identity Telegram error:',
                error.response?.data ||
                error.message
            );

            return res.status(502).json({
                ok: false,
                error:
                    'Не удалось отправить identity event'
            });
        }
    }

    if (dedupeKey) {
        plenoshnayaIdentifyRecent.set(
            dedupeKey,
            Date.now()
        );
    }

    return res.json({
        ok: true,
        identified: true
    });
});



function getPlenoshnayaDirectAttribution(data = {}) {
    const campaigns = {
        '715585055': 'Поиск',
        '715209100': 'Карты',
        '707458653': 'ЕПК (РСЯ + Карты)',
        '715588050': 'РСЯ — догоняющая реклама'
    };
    const groups = {
        '5817622983': 'Тонировка',
        '5817623940': 'Атермальная тонировка',
        '5817628677': 'Бронирование фар',
        '5817631879': 'Бронирование лобового',
        '5817632596': 'Оклейка зон риска',
        '5817633890': 'Растонировка',
        '5817680791': 'Бренд (Плёношная)',
        '5810620816': 'Тонировка',
        '5817658284': 'Атермальная тонировка',
        '5817658847': 'Бронирование фар',
        '5817660853': 'Бронирование лобового',
        '5817662030': 'Оклейка зон риска',
        '5817662554': 'Растонировка',
        '5817666046': 'Посетители сайта без заявки',
        '5719936201': 'Все услуги'
    };
    const id = value => {
        const clean = String(value || '').trim();
        return /^\d{1,24}$/.test(clean) ? clean : '';
    };
    const supplied = data.sourceData;
    const age = Number(supplied?.captured_at);
    const validHistory = supplied &&
        typeof supplied === 'object' &&
        !Array.isArray(supplied) &&
        supplied.traffic === 'Яндекс Директ' &&
        Number.isFinite(age) &&
        age <= Date.now() &&
        age > Date.now() - 30 * 86400000;
    const source = validHistory ? supplied : null;
    const currentDirect =
        ['yandex', 'ya'].includes(String(data.utmSource || '').toLowerCase()) &&
        /^(cpc|ppc|paid|cpm|search|display)$/i.test(String(data.utmMedium || '')) ||
        Boolean(data.yclid);
    if (!source && !currentDirect) return null;

    const campaignId = id(source?.campaign_id || data.utmCampaign);
    const groupId = id(source?.group_id ||
        String(data.utmContent || '').split('_')[0]);
    const campaign = campaigns[campaignId] ||
        (campaignId ? 'кампания №' + campaignId : 'кампания не определена');
    const service = groups[groupId] || '';
    const place = ['Поиск', 'РСЯ'].includes(source?.place)
        ? source.place
        : ({search: 'Поиск', context: 'РСЯ'})[String(data.sourceType || '')] || '';
    let keyword = cleanPlenoshnayaLeadValue(
        source?.keyword || data.utmTerm ||
        data.searchPhrase || data.adPhrase, 120
    );
    if (keyword === '---autotargeting') keyword = 'автотаргетинг';
    if (/^\{[^}]+\}$/.test(keyword) || keyword === '—') keyword = '';
    const returned = source?.returning === true;
    const label = 'Яндекс Директ · ' + campaign +
        (service ? ' — ' + service : '') +
        (place && campaign !== place ? ' (' + place + ')' : '') +
        (returned ? ' · повторный визит' : '');
    return { label: label.slice(0, 260), keyword };
}

function buildPlenoshnayaContactClickText(data = {}) {
    const labels = {
        phone_click: '📞 ПЛЁНОШНАЯ · ЗВОНОК',
        whatsapp_click: '🟢 ПЛЁНОШНАЯ · WHATSAPP',
        telegram_click: '🔵 ПЛЁНОШНАЯ · TELEGRAM'
    };

    const clean = (value, max = 160) =>
        cleanPlenoshnayaLeadValue(value, max);

    const direct = getPlenoshnayaDirectAttribution(data);
    const traffic = getPlenoshnayaVisitTraffic({
        page: data.page,
        firstPage: data.firstPage,
        referrer: data.referrer,
        firstReferrer: data.firstReferrer,
        utmSource: data.utmSource,
        utmMedium: data.utmMedium,
        utmTerm: data.utmTerm,
        adPhrase: data.adPhrase,
        searchPhrase: data.searchPhrase,
        yclid: data.yclid
    });

    const parts = String(data.calculatorSelection || '')
        .split(/\s*\|\s*/)
        .map(value => value.trim());

    const selected = label => {
        const part = parts.find(value =>
            value.toLowerCase().startsWith(label.toLowerCase() + ':')
        );
        return part ? clean(part.slice(part.indexOf(':') + 1), 85) : '';
    };

    const car = selected('Авто');
    const service = selected('Услуги');
    const price = selected('Цена');
    const calculation = [car, service, price].filter(Boolean).join(' · ');

    const linkedPhone = (
        String(data.linkText || '').match(/tel:\+?[\d()\s-]{7,}/i) || []
    )[0];
    const phone = clean(
        data.phone || (linkedPhone || '').replace(/^tel:/i, '').trim(),
        40
    );

    const secondsText = String(data.sessionSeconds || '').trim();
    const seconds = /^\d+$/.test(secondsText)
        ? Math.min(Number(secondsText), 86400)
        : null;
    const duration = seconds === null
        ? ''
        : Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

    const location = clean(data.ipInfo?.city, 70);
    const device = clean(data.device, 60);
    const context = [location, device].filter(Boolean).join(' · ');
    const visit = /^\d+$/.test(String(data.visitCount || ''))
        ? 'визит №' + data.visitCount
        : '';
    const session = [
        duration ? duration + ' на сайте' : '',
        visit
    ].filter(Boolean).join(' · ');

    return [
        labels[data.eventType] || 'ПЛЁНОШНАЯ · КЛИК',
        phone && data.eventType === 'phone_click'
            ? '☎️ ' + phone
            : null,
        data.page ? '🔗 ' + clean(data.page, 240)
            : (data.pageTitle ? '📄 ' + clean(data.pageTitle, 100) : null),
        calculation ? '🧮 ' + calculation : null,
        '🚦 Трафик: ' + (direct ? direct.label : traffic.type),
        (direct?.keyword || traffic.keyword) &&
        (direct?.keyword || traffic.keyword) !== '—' &&
        !/^(не передан поисковиком|не указан в метках)$/i.test(
            direct?.keyword || traffic.keyword
        )
            ? (direct ? '🔎 Ключ: ' : '🔎 Запрос: ') +
                clean(direct?.keyword || traffic.keyword, 100)
            : null,
        context ? '📍 ' + context : null,
        session ? '⏱ ' + session : null,
        data.knownLead ? '✅ Ранее оставлял заявку' : null
    ].filter(Boolean).join('\n').slice(0, 850);
}

app.get('/api/plenoshnaya/source.js', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.type('application/javascript');
    res.sendFile(
        require('path').join(__dirname, 'public', 'plenoshnaya-attribution.js')
    );
});

// ============================================================
// ПЛЁНОШНАЯ — СОБЫТИЯ С САЙТА
// ============================================================

app.post(
    '/api/plenoshnaya/event',
    express.text({
        type: 'text/plain',
        limit: '32kb'
    }),
    async (req, res) => {
        if (!isPlenoshnayaOriginAllowed(req)) {
            return res.status(403).json({
                ok: false,
                error: 'Origin not allowed'
            });
        }

        if (
            !PLENOSHNAYA_TG_BOT_TOKEN ||
            !PLENOSHNAYA_TG_CHAT_ID
        ) {
            return res.status(503).json({
                ok: false,
                error: 'Telegram is not configured'
            });
        }

        let body = req.body || {};

        if (typeof body === 'string') {
            try {
                body = JSON.parse(body);
            } catch (error) {
                return res.status(400).json({
                    ok: false,
                    error: 'Invalid event payload'
                });
            }
        }

        const sourceData = (
            body.plenoshnaya_source &&
            typeof body.plenoshnaya_source === 'object' &&
            !Array.isArray(body.plenoshnaya_source)
        ) ? body.plenoshnaya_source : null;

        const eventType =
            cleanPlenoshnayaLeadValue(
                body.type,
                80
            );

        const supportedEvents = new Set([
            'visit_start',
            'page_view',
            'heartbeat',
            'visit_end',
            'form_open',
            'phone_click',
            'whatsapp_click',
            'telegram_click',
            'yclients_open',
            'calculator_action',
            'consent_accept',
            'consent_necessary',
            'contact_share'
        ]);

        if (!supportedEvents.has(eventType)) {
            return res.status(400).json({
                ok: false,
                error: 'Unsupported event'
            });
        }

        const phone =
            cleanPlenoshnayaLeadValue(
                body.phone,
                80
            );

        const name =
            cleanPlenoshnayaLeadValue(
                body.name,
                160
            );

        const email =
            cleanPlenoshnayaLeadValue(
                body.email,
                254
            );

        const placement =
            cleanPlenoshnayaLeadValue(
                body.placement,
                120
            ) || 'page';

        const linkText =
            cleanPlenoshnayaLeadValue(
                body.link_text ||
                body.linkText,
                200
            );

        const page =
            cleanPlenoshnayaLeadValue(
                body.page,
                1000
            );

        const pageTitle =
            cleanPlenoshnayaLeadValue(
                body.page_title ||
                body.pageTitle,
                300
            );

        const referrer =
            cleanPlenoshnayaLeadValue(
                body.referrer,
                1000
            );

        const utmSource =
            cleanPlenoshnayaLeadValue(
                body.utm_source,
                200
            );

        const utmMedium =
            cleanPlenoshnayaLeadValue(
                body.utm_medium,
                200
            );

        const utmCampaign =
            cleanPlenoshnayaLeadValue(
                body.utm_campaign,
                300
            );

        const utmContent =
            cleanPlenoshnayaLeadValue(
                body.utm_content,
                300
            );

        const utmTerm =
            cleanPlenoshnayaLeadValue(
                body.utm_term,
                300
            );

        const searchPhrase =
            cleanPlenoshnayaLeadValue(
                body.search_phrase ||
                body.searchPhrase,
                500
            );

        const adPhrase =
            cleanPlenoshnayaLeadValue(
                body.ad_phrase ||
                body.adPhrase,
                500
            );

        const yclid =
            cleanPlenoshnayaLeadValue(
                body.yclid,
                500
            );

        const eventId =
            cleanPlenoshnayaLeadValue(
                body.event_id ||
                body.eventId,
                100
            );

        const visitorId =
            cleanPlenoshnayaLeadValue(
                body.visitor_id ||
                body.visitorId,
                120
            );

        const sessionId =
            cleanPlenoshnayaLeadValue(
                body.session_id ||
                body.sessionId,
                120
            );

        const visitCount =
            cleanPlenoshnayaLeadValue(
                body.visit_count ||
                body.visitCount,
                20
            );

        const device =
            cleanPlenoshnayaLeadValue(
                body.device,
                240
            );

        const browser =
            cleanPlenoshnayaLeadValue(
                body.browser,
                240
            );

        const language =
            cleanPlenoshnayaLeadValue(
                body.language,
                80
            );

        const timezone =
            cleanPlenoshnayaLeadValue(
                body.timezone,
                120
            );

        const screen =
            cleanPlenoshnayaLeadValue(
                body.screen,
                80
            );

        const knownLead =
            body.known_lead === true ||
            String(body.known_lead || '').toLowerCase() === 'true';

        const userAgent =
            cleanPlenoshnayaLeadValue(
                req.get('user-agent'),
                500
            );

        const acceptLanguage =
            cleanPlenoshnayaLeadValue(
                req.get('accept-language'),
                240
            );

        const clientHints =
            cleanPlenoshnayaLeadValue(
                req.get('sec-ch-ua'),
                300
            );

        const clientPlatform =
            cleanPlenoshnayaLeadValue(
                req.get('sec-ch-ua-platform'),
                120
            );

        const forwardedFor =
            cleanPlenoshnayaLeadValue(
                req.get('x-forwarded-for'),
                300
            );

        const visitorIp =
            cleanPlenoshnayaLeadValue(
                (forwardedFor
                    ? forwardedFor.split(',')[0]
                    : req.ip),
                120
            );

        const countryHeader =
            cleanPlenoshnayaLeadValue(
                req.get('cf-ipcountry') ||
                req.get('x-vercel-ip-country') ||
                req.get('x-country-code'),
                40
            );

        const deviceModel =
            cleanPlenoshnayaLeadValue(
                body.device_model ||
                body.deviceModel,
                160
            );

        const platformVersion =
            cleanPlenoshnayaLeadValue(
                body.platform_version ||
                body.platformVersion,
                160
            );

        const browserVersions =
            cleanPlenoshnayaLeadValue(
                body.browser_versions ||
                body.browserVersions,
                300
            );

        const cpu =
            cleanPlenoshnayaLeadValue(
                body.cpu,
                80
            );

        const memory =
            cleanPlenoshnayaLeadValue(
                body.memory,
                80
            );

        const connection =
            cleanPlenoshnayaLeadValue(
                body.connection,
                160
            );

        const viewport =
            cleanPlenoshnayaLeadValue(
                body.viewport,
                80
            );

        const devicePixelRatio =
            cleanPlenoshnayaLeadValue(
                body.device_pixel_ratio ||
                body.devicePixelRatio,
                40
            );

        const touchPoints =
            cleanPlenoshnayaLeadValue(
                body.touch_points ||
                body.touchPoints,
                40
            );

        const colorDepth =
            cleanPlenoshnayaLeadValue(
                body.color_depth ||
                body.colorDepth,
                40
            );

        const orientation =
            cleanPlenoshnayaLeadValue(
                body.orientation,
                80
            );

        const darkMode =
            cleanPlenoshnayaLeadValue(
                body.dark_mode ||
                body.darkMode,
                20
            );

        const reducedMotion =
            cleanPlenoshnayaLeadValue(
                body.reduced_motion ||
                body.reducedMotion,
                20
            );

        const cookiesEnabled =
            cleanPlenoshnayaLeadValue(
                body.cookies_enabled ||
                body.cookiesEnabled,
                20
            );

        const dnt =
            cleanPlenoshnayaLeadValue(
                body.dnt,
                40
            );

        const gpc =
            cleanPlenoshnayaLeadValue(
                body.gpc,
                40
            );

        const sessionSeconds =
            cleanPlenoshnayaLeadValue(
                body.session_seconds ||
                body.sessionSeconds,
                40
            );

        const pageCount =
            cleanPlenoshnayaLeadValue(
                body.page_count ||
                body.pageCount,
                40
            );

        const firstPage =
            cleanPlenoshnayaLeadValue(
                body.first_page ||
                body.firstPage,
                1000
            );

        const firstReferrer =
            cleanPlenoshnayaLeadValue(
                body.first_referrer ||
                body.firstReferrer,
                1000
            );

        const pageHistory =
            cleanPlenoshnayaLeadValue(
                body.page_history ||
                body.pageHistory,
                1400
            );

        const calculatorSelection =
            cleanPlenoshnayaLeadValue(
                body.calculator_selection ||
                body.calculatorSelection,
                1200
            );

        const metrikaClientId =
            cleanPlenoshnayaLeadValue(
                body.metrika_client_id ||
                body.metrikaClientId ||
                body.client_id,
                120
            );

        const eventLabel =
            cleanPlenoshnayaLeadValue(
                body.event_label ||
                body.eventLabel,
                320
            );

        const ipInfo =
            await getPlenoshnayaIpInfo(
                visitorIp
            );

        const source =
            [utmSource, utmMedium]
                .filter(Boolean)
                .join(' / ');

        let visitCardResult = null;

        try {
            visitCardResult =
                await upsertPlenoshnayaVisitCard({
                    eventType,
                    eventLabel,
                    visitorId,
                    sessionId,
                    visitCount,
                    pageCount,
                    pageHistory,
                    calculatorSelection,
                    metrikaClientId,
                    page,
                    pageTitle,
                    referrer,
                    utmSource,
                    utmMedium,
                    utmCampaign,
                    utmContent,
                    utmTerm,
                    searchPhrase,
                    adPhrase,
                    yclid,
                    device,
                    browser,
                    language,
                    timezone,
                    screen,
                    viewport,
                    devicePixelRatio,
                    touchPoints,
                    colorDepth,
                    orientation,
                    darkMode,
                    reducedMotion,
                    cookiesEnabled,
                    dnt,
                    gpc,
                    deviceModel,
                    platformVersion,
                    browserVersions,
                    cpu,
                    memory,
                    connection,
                    firstPage,
                    firstReferrer,
                    visitorIp,
                    countryHeader,
                    clientPlatform,
                    clientHints,
                    acceptLanguage,
                    userAgent,
                    placement,
                    ipInfo,
                    name,
                    phone
                });
        } catch (visitCardError) {
            console.warn(
                'Plenoshnaya visit card update skipped:',
                visitCardError.response?.data ||
                visitCardError.message
            );
        }

        if (
            eventType === 'yclients_open'
        ) {
            rememberPlenoshnayaYclientsIntent({
                visitorId,
                sessionId,
                visitorIp,
                page,
                pageTitle,
                calculatorSelection,
                phone,
                name,
                linkText
            });
        }

        const separateTelegramAlerts =
            new Set([
                'phone_click',
                'whatsapp_click',
                'telegram_click'
            ]);

        if (
            !separateTelegramAlerts.has(
                eventType
            )
        ) {
            return res.json({
                ok: true,
                telegramSent: false,
                visitCardUpdated:
                    Boolean(
                        visitCardResult?.updated
                    ),
                liveCard:
                    true
            });
        }

        const text = buildPlenoshnayaContactClickText({
            sourceData,
            sourceType: cleanPlenoshnayaLeadValue(body.src, 30),
            utmCampaign,
            utmContent,
            eventType,
            phone,
            linkText,
            page,
            pageTitle,
            calculatorSelection,
            utmSource,
            utmMedium,
            utmTerm,
            searchPhrase,
            adPhrase,
            yclid,
            referrer,
            firstReferrer,
            firstPage,
            ipInfo,
            device,
            sessionSeconds,
            visitCount,
            knownLead
        });

        try {
            const telegramResponse =
                await axios.post(
                    `https://api.telegram.org/bot${PLENOSHNAYA_TG_BOT_TOKEN}/sendMessage`,
                    {
                        chat_id:
                            PLENOSHNAYA_TG_CHAT_ID,

                        text,

                        disable_web_page_preview:
                            true
                    },
                    {
                        timeout:
                            10000
                    }
                );

            if (!telegramResponse.data?.ok) {
                throw new Error(
                    telegramResponse.data?.description ||
                    'Telegram returned ok=false'
                );
            }

            return res.json({
                ok: true,
                telegramSent: true
            });

        } catch (error) {
            console.error(
                `Plenoshnaya ${eventType} Telegram error:`,
                error.response?.data ||
                error.message
            );

            return res.status(502).json({
                ok: false,
                error:
                    'Не удалось отправить событие'
            });
        }
    }
);

// ============================================================
// 1. ПОИСК ГОРОДОВ CDEK
// ============================================================

app.post('/api/search-cities', async (req, res) => {
    try {
        const query = String(req.body.query || '').trim();

        if (query.length < 2) {
            return res.json({ cities: [] });
        }

        const cacheKey = query.toLowerCase();
        const cached = getCached(cityCache, cacheKey);

        if (cached) {
            return res.json({ cities: cached, cached: true });
        }

        const token = await getCdekToken();

        // Специальный метод СДЭК для автодополнения.
        // В отличие от /location/cities он нормально работает по префиксу "Моск", "Санкт" и т.п.
        const response = await axios.get(
            `${CDEK_API}/location/suggest/cities`,
            {
                headers: {
                    Authorization: `Bearer ${token}`
                },
                params: {
                    name: query,
                    country_code: 'RU'
                },
                timeout: 6000
            }
        );

        const cities = (response.data || [])
            .map(item => {
                const fullName = String(item.full_name || '').trim();
                const parts = fullName
                    .split(',')
                    .map(part => part.trim())
                    .filter(Boolean);

                const name = parts[0] || fullName;
                const country = parts.length > 1 ? parts[parts.length - 1] : 'Россия';
                const region = parts.length > 2
                    ? parts.slice(1, -1).join(', ')
                    : (parts[1] || '');

                return {
                    code: Number(item.code),
                    name,
                    postalCode: '',
                    region,
                    country,
                    fullName
                };
            })
            .filter(city => city.code && city.name)
            .slice(0, 10);

        setCached(cityCache, cacheKey, cities);

        res.json({ cities });
    } catch (error) {
        console.error(
            'CDEK city suggest error:',
            error.response?.data || error.message
        );

        res.status(500).json({
            error: 'Ошибка поиска города',
            cities: []
        });
    }
});

// ============================================================
// 2. ПОИСК АДРЕСОВ
// ============================================================

app.post('/api/search-addresses', async (req, res) => {
    try {
        const query = String(req.body.query || '').trim();
        const city = String(
            req.body.cityName ||
            req.body.city ||
            ''
        ).trim();

        if (query.length < 2) {
            return res.json({
                addresses: []
            });
        }

        const searchQuery = city
            ? `${city}, ${query}`
            : query;

        const response = await axios.get(
            'https://nominatim.openstreetmap.org/search',
            {
                params: {
                    q: searchQuery,
                    format: 'jsonv2',
                    addressdetails: 1,
                    limit: 8,
                    countrycodes: 'ru'
                },
                headers: {
                    'User-Agent': 'RTN.PRO/1.0 (https://rtn.pro)',
                    'Accept-Language': 'ru'
                },
                timeout: 10000
            }
        );

        const addresses = (response.data || []).map((item, index) => {
            const road = String(
                item.address?.road ||
                item.address?.pedestrian ||
                item.address?.street ||
                item.address?.residential ||
                ''
            ).trim();

            const house = String(
                item.address?.house_number ||
                ''
            ).trim();

            const postcode = String(
                item.address?.postcode ||
                ''
            ).trim();

            const displayName = String(
                item.display_name ||
                ''
            ).trim();

            const label = [road, house]
                .filter(Boolean)
                .join(', ') || displayName;

            return {
                id: String(
                    item.place_id ||
                    `${index}-${item.lat || ''}-${item.lon || ''}`
                ),
                label,
                road,
                house,
                postcode,
                displayName,
                lat: Number(item.lat) || 0,
                lon: Number(item.lon) || 0
            };
        }).filter(item => item.label);

        res.json({
            addresses
        });

    } catch (error) {
        console.error(
            'Address search error:',
            error.response?.data || error.message
        );

        res.status(500).json({
            error: 'Ошибка поиска адреса',
            addresses: []
        });
    }
});

// ============================================================
// 3. ПУНКТЫ ВЫДАЧИ CDEK
// ============================================================

app.post('/api/get-pickup-points', async (req, res) => {
    try {
        const cityCode = Number(req.body.cityCode);

        if (!cityCode) {
            return res.status(400).json({
                error: 'Не указан код города',
                points: []
            });
        }

        const token = await getCdekToken();

        const response = await axios.get(
            `${CDEK_API}/deliverypoints`,
            {
                headers: {
                    Authorization: `Bearer ${token}`
                },
                params: {
                    city_code: cityCode,
                    type: 'PVZ'
                },
                timeout: 15000
            }
        );

        const points = (response.data || []).map(point => ({
            code: point.code,
            name: point.name || point.code,
            address: point.location?.address || point.location?.address_full || '',
            city: point.location?.city || '',
            workTime: point.work_time || '',
            phone: point.phones?.[0]?.number || '',
            lat: Number(point.location?.latitude || 0),
            lon: Number(point.location?.longitude || 0),
            nearestStation: point.nearest_station || '',
            metroStation: point.nearest_metro_station || '',
            weightLimit: Number(point.weight_max || 0),
            dimensions: Array.isArray(point.dimensions)
                ? point.dimensions.map(d => [d.width, d.height, d.depth].filter(Boolean).join('×')).filter(Boolean).join(', ')
                : ''
        }));

        res.json({
            points
        });

    } catch (error) {
        console.error(
            'CDEK pickup points error:',
            error.response?.data || error.message
        );

        res.status(500).json({
            error: 'Ошибка загрузки пунктов выдачи',
            points: []
        });
    }
});

// ============================================================
// 4. РАСЧЁТ ДОСТАВКИ CDEK
// ============================================================

app.post('/api/calculate-delivery', async (req, res) => {
    try {
        const {
            cityCode,
            deliveryType,
            deliveryMethod,

            packageWeight,
            packageLength,
            packageWidth,
            packageHeight,

            // Обратная совместимость.
            weight,
            length,
            width,
            height
        } = req.body;

        if (!cityCode) {
            return res.status(400).json({
                error: 'Не указан город доставки'
            });
        }

        const isCourier =
            deliveryType === 'courier' ||
            deliveryMethod === 'cdek_courier';

        /*
         * ВАЖНО:
         * Не берём "самый дешёвый" тариф из tarifflist.
         * Иначе СДЭК может вернуть служебные/фулфилмент-тарифы
         * вроде 358 "Фулфилмент. Выдача склад-склад".
         *
         * Для нашего интернет-магазина фиксируем:
         * 136 = Посылка склад-склад (до ПВЗ)
         * 137 = Посылка склад-дверь (курьер)
         */
        const tariffCode = isCourier ? 137 : 136;

        const normalizedWeight = Math.max(
            1,
            Number(packageWeight ?? weight) || 1000
        );

        const normalizedLength = Math.max(
            1,
            Number(packageLength ?? length) || 35
        );

        const normalizedWidth = Math.max(
            1,
            Number(packageWidth ?? width) || 25
        );

        const normalizedHeight = Math.max(
            1,
            Number(packageHeight ?? height) || 20
        );

        const cacheKey = [
            cityCode,
            tariffCode,
            normalizedWeight,
            normalizedLength,
            normalizedWidth,
            normalizedHeight
        ].join(':');

        const cached = getDeliveryCached(cacheKey);

        if (cached) {
            return res.json({
                ...cached,
                cached: true
            });
        }

        const token = await getCdekToken();

        const payload = {
            type: 1,
            currency: 1,
            lang: 'rus',
            tariff_code: tariffCode,

            // Москва — город отправления.
            from_location: {
                code: Number(process.env.CDEK_FROM_CITY_CODE || 44)
            },

            to_location: {
                code: Number(cityCode)
            },

            packages: [
                {
                    weight: normalizedWeight,
                    length: normalizedLength,
                    width: normalizedWidth,
                    height: normalizedHeight
                }
            ]
        };

        const response = await axios.post(
            `${CDEK_API}/calculator/tariff`,
            payload,
            {
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                timeout: 9000
            }
        );

        const data = response.data || {};

        const deliveryPrice = Number(
            data.delivery_sum ??
            data.total_sum ??
            data.price ??
            0
        );

        if (!Number.isFinite(deliveryPrice) || deliveryPrice <= 0) {
            console.error(
                'CDEK tariff response without valid price:',
                JSON.stringify({
                    tariffCode,
                    cityCode,
                    response: data
                })
            );

            return res.status(422).json({
                error: 'СДЭК не вернул стоимость доставки',
                details: data.errors || data.message || null
            });
        }

        const result = {
            deliveryPrice,
            price: deliveryPrice,
            tariffCode,
            tariffName:
                data.tariff_name ||
                (isCourier
                    ? 'Посылка склад-дверь'
                    : 'Посылка склад-склад'),
            periodMin:
                data.period_min ??
                null,
            periodMax:
                data.period_max ??
                null,
            deliveryMode:
                isCourier ? 3 : 4
        };

        setDeliveryCached(cacheKey, result);

        return res.json(result);

    } catch (error) {
        const cdekData = error.response?.data;

        console.error(
            'CDEK delivery calculation error:',
            cdekData || error.message
        );

        const cdekMessage =
            cdekData?.errors?.[0]?.message ||
            cdekData?.message ||
            error.message ||
            'Неизвестная ошибка';

        return res.status(
            error.response?.status &&
            error.response.status >= 400 &&
            error.response.status < 500
                ? 422
                : 500
        ).json({
            error: 'Не удалось рассчитать доставку СДЭК',
            details: cdekMessage
        });
    }
});

// ============================================================
// ТЕЛЕФОН ДЛЯ ЮKASSA
// ============================================================

function normalizeRuPhoneForYooKassa(value) {
    let digits = String(value || '')
        .replace(/\D/g, '');

    if (
        digits.length === 11 &&
        digits.startsWith('8')
    ) {
        digits =
            '7' +
            digits.slice(1);

    } else if (digits.length === 10) {
        digits =
            '7' +
            digits;
    }

    if (!/^7\d{10}$/.test(digits)) {
        return '';
    }

    return '+' + digits;
}

function normalizeEmailForYooKassa(value) {
    const email =
        String(value || '')
            .trim()
            .toLowerCase();

    if (
        !email ||
        email.length > 254 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/
            .test(email)
    ) {
        return '';
    }

    return email;
}

// ============================================================
// ФОРМИРОВАНИЕ ЧЕКА ЮKASSA
// ============================================================

function buildReceiptItems(
    items,
    delivery,
    paymentAmount
) {
    const deliveryPrice =
        Number(delivery?.price || 0);

    const targetGoodsTotal = Math.max(
        0,
        Math.round(
            (paymentAmount - deliveryPrice) * 100
        )
    );

    const units = [];

    (items || []).forEach(item => {
        const qty = Math.max(
            1,
            Number(item.quantity || 1)
        );

        const unitPrice = Math.max(
            0,
            Number(item.price || 0)
        );

        for (let i = 0; i < qty; i += 1) {
            units.push({
                description:
                    item.name +
                    ' (' +
                    (item.flavor || 'стандарт') +
                    ')',

                baseCents:
                    Math.round(
                        unitPrice * 100
                    )
            });
        }
    });

    const baseGoodsTotal =
        units.reduce(
            (sum, unit) =>
                sum + unit.baseCents,
            0
        );

    let distributed = 0;

    const receiptItems =
        units.map((unit, index) => {
            let cents;

            if (
                index ===
                units.length - 1
            ) {
                cents = Math.max(
                    1,
                    targetGoodsTotal -
                        distributed
                );

            } else if (
                baseGoodsTotal > 0
            ) {
                cents = Math.max(
                    1,
                    Math.floor(
                        targetGoodsTotal *
                        unit.baseCents /
                        baseGoodsTotal
                    )
                );

                distributed += cents;

            } else {
                cents = 1;
                distributed += cents;
            }

            return {
                description:
                    unit.description.slice(
                        0,
                        128
                    ),

                quantity: 1,

                amount: {
                    value:
                        (
                            cents / 100
                        ).toFixed(2),

                    currency: 'RUB'
                },

                vat_code: 1,
                payment_mode: 'full_payment',
                payment_subject: 'commodity'
            };
        });

    // Доставка идёт отдельной услугой
    if (deliveryPrice > 0) {
        receiptItems.push({
            description:
                (
                    'Доставка (' +
                    (
                        delivery?.method ||
                        'СДЭК'
                    ) +
                    ')'
                ).slice(0, 128),

            quantity: 1,

            amount: {
                value:
                    deliveryPrice.toFixed(2),

                currency: 'RUB'
            },

            vat_code: 1,
            payment_mode: 'full_payment',
            payment_subject: 'service'
        });
    }

    return receiptItems;
}

// ============================================================
// 5. СОЗДАНИЕ ПЛАТЕЖА ЮKASSA
// ============================================================


app.get('/api/yookassa/check', async (req, res) => {
    const rawShop =
        String(RAW_YOOKASSA_SHOP_ID || '');

    const rawKey =
        String(RAW_YOOKASSA_SECRET_KEY || '');

    const safeDiagnostics = {
        configured:
            Boolean(
                YOOKASSA_SHOP_ID &&
                YOOKASSA_SECRET_KEY
            ),

        shopIdMasked:
            YOOKASSA_SHOP_ID
                ? `***${YOOKASSA_SHOP_ID.slice(-4)}`
                : null,

        shopIdLength:
            YOOKASSA_SHOP_ID.length,

        secretKeyLength:
            YOOKASSA_SECRET_KEY.length,

        rawShopHadOuterWhitespace:
            rawShop !== rawShop.trim(),

        rawSecretHadOuterWhitespace:
            rawKey !== rawKey.trim(),

        rawShopHadQuotes:
            /^["'].*["']$/.test(
                rawShop.trim()
            ),

        rawSecretHadQuotes:
            /^["'].*["']$/.test(
                rawKey.trim()
            )
    };

    if (
        !YOOKASSA_SHOP_ID ||
        !YOOKASSA_SECRET_KEY
    ) {
        return res.status(500).json({
            ok: false,
            error:
                'YOOKASSA_SHOP_ID или YOOKASSA_SECRET_KEY отсутствует в Render',
            ...safeDiagnostics
        });
    }

    try {
        // Безопасный GET: ничего не создаёт и не списывает.
        // Проверяет именно ту пару shopId/key, которую реально видит Render.
        const response =
            await axios.get(
                'https://api.yookassa.ru/v3/payments?limit=1',
                {
                    auth: {
                        username:
                            YOOKASSA_SHOP_ID,

                        password:
                            YOOKASSA_SECRET_KEY
                    },

                    headers: {
                        'Accept':
                            'application/json'
                    },

                    timeout:
                        15000
                }
            );

        return res.status(200).json({
            ok: true,
            yookassaStatus:
                response.status,
            ...safeDiagnostics
        });

    } catch (error) {
        const yooError =
            error.response?.data;

        return res
            .status(
                error.response?.status ||
                500
            )
            .json({
                ok: false,

                yookassaStatus:
                    error.response?.status ||
                    null,

                code:
                    yooError?.code ||
                    null,

                description:
                    yooError?.description ||
                    error.message,

                ...safeDiagnostics
            });
    }
});

// ============================================================
// PAYMENT STATUS FALLBACK
// Клиент вызывает этот endpoint после возврата из ЮKassa.
// Это резервный путь для Telegram-уведомления, если webhook
// payment.succeeded по какой-либо причине не дошёл.
// ============================================================

app.get('/api/payment-status/:paymentId', async (req, res) => {
    try {
        const paymentId =
            String(req.params?.paymentId || '')
                .trim();

        if (!paymentId) {
            return res.status(400).json({
                ok: false,
                error: 'Не указан payment id'
            });
        }

        const payment =
            await getYooKassaPayment(
                paymentId
            );

        const succeeded =
            payment?.status === 'succeeded' &&
            payment?.paid === true;

        let notificationSent = true;

        if (succeeded) {
            upsertLocalOrder({
                orderId: payment?.metadata?.orderId,
                paymentId: payment?.id,
                paymentStatus: payment?.status,
                paid: true,
                paidAt: payment?.captured_at || new Date().toISOString()
            });

            // Convert the cart only after a verified successful payment, not
            // when the customer merely opens the payment page.
            try {
                await markCheckoutByEmail(payment?.metadata?.customerEmail || '');
            } catch (marketingError) {
                console.error('RTN paid-cart conversion error:', marketingError.message);
            }

            // Fallback when the payment webhook has not reached the server yet.
            try {
                const paidOrderForMail=readOrders().find(o=>String(o.orderId||'')===String(payment?.metadata?.orderId||''));
                sendPaidOrderConfirmation(payment,paidOrderForMail).catch(mailError=>console.error('RTN paid order email:',mailError.code||mailError.message));
            } catch(mailError) {console.error('RTN paid order email fallback:',mailError.code||mailError.message);}

            await touchPaidUserLoyalty(payment);

            // Webhook может не дойти, поэтому success-page fallback обязан
            // так же подтвердить внешний платёж в SafeRoute.
            try {
                const safeRouteResult =
                    await confirmPaidSafeRouteOrder(
                        payment
                    );

                if (safeRouteResult?.ok) {
                    console.log(
                        `SafeRoute order ${safeRouteResult.orderId}: payment confirmed by success-page fallback`
                    );
                }
            } catch (safeRouteError) {
                console.error(
                    'SafeRoute payment confirmation fallback error:',
                    safeRouteError?.safeRouteResult ||
                    safeRouteError?.message ||
                    safeRouteError
                );
            }

            try {
                const sent =
                    await sendPaidOrderToTelegram(
                        payment
                    );

                if (sent) {
                    console.log(
                        `YooKassa payment ${paymentId}: paid notification sent to Telegram by success-page fallback`
                    );
                }
            } catch (telegramError) {
                notificationSent = false;
                console.error(
                    'RTN paid order Telegram fallback error:',
                    telegramError.response?.data ||
                    telegramError.message
                );
            }


            try {
                const dealId =
                    await syncPaidOrderToBitrix(
                        payment
                    );

                console.log(
                    `YooKassa payment ${paymentId}: paid order synced to Bitrix24 by success-page fallback, deal ${dealId}`
                );

                try {
                    const referralReward =
                        await awardReferralCoinsForPayment(
                            payment,
                            dealId
                        );

                    if (referralReward?.rewardCoins > 0) {
                        console.log(
                            `RTN referral reward fallback: +${referralReward.rewardCoins} RC for payment ${paymentId}`
                        );
                    }
                } catch (referralError) {
                    console.error(
                        'RTN referral reward fallback error:',
                        referralError.message
                    );
                }
            } catch (bitrixError) {
                console.error(
                    'RTN paid order Bitrix24 fallback error:',
                    bitrixError.response?.data ||
                    bitrixError.message
                );
            }
        }

        return res.json({
            ok: true,
            paymentId:
                payment?.id || paymentId,
            status:
                payment?.status || 'unknown',
            paid:
                payment?.paid === true,
            succeeded,
            notificationSent,
            orderId:
                payment?.metadata?.orderId || ''
        });

    } catch (error) {
        console.error(
            'YooKassa payment status check error:',
            error.response?.data ||
            error.message
        );

        return res.status(503).json({
            ok: false,
            error:
                'Не удалось проверить статус платежа'
        });
    }
});

app.post('/api/contact', async (req, res) => {
    try {
        const name = compactTelegramValue(req.body?.name, '—');
        const email = compactTelegramValue(req.body?.email, '—');
        const message = compactTelegramValue(req.body?.message, '—').slice(0, 2000);

        if (name === '—' || email === '—' || message === '—') {
            return res.status(400).json({ ok: false, error: 'Заполните все поля' });
        }

        await sendTelegramText([
            '📨 RTN.PRO — ОБРАТНАЯ СВЯЗЬ',
            '',
            `Имя: ${name}`,
            `Email: ${email}`,
            '',
            `Сообщение: ${message}`
        ].join('\n'));

        return res.json({ ok: true });
    } catch (error) {
        console.error('RTN contact Telegram error:', error.response?.data || error.message);
        return res.status(503).json({ ok: false, error: 'Не удалось отправить сообщение' });
    }
});

function buildPaymentDescription({ orderId, customerName, items }) {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const shorten = (value, max) => value.length <= max ? value : value.slice(0, max - 1) + '…';
    const order = shorten(clean(orderId), 40);
    const name = shorten(clean(customerName), 28);
    const summary = (Array.isArray(items) ? items : []).map(item => {
        const title = clean(item?.name || item?.productName) || 'Товар';
        const quantity = Math.max(1, Math.floor(Number(item?.quantity) || 1));
        return `${title} ×${quantity}`;
    }).join(', ');
    return shorten([
        'RTN.PRO',
        order ? `Заказ ${order}` : 'Заказ',
        name,
        summary
    ].filter(Boolean).join(' · '), 128);
}

app.post('/api/create-payment', async (req, res) => {
    let localOrderReference = '';
    try {
        const {
            amount,
            items,
            customer,
            delivery,
            orderId,
            comment,
            promoCode,
            pricing
        } = req.body;

        // Сумма с фронта используется только как контроль.
        // Финальную сумму рассчитывает backend из товаров, скидок и доставки.
        const clientPaymentAmount =
            Number(amount);

        if (
            !Number.isFinite(clientPaymentAmount) ||
            clientPaymentAmount <= 0
        ) {
            return res.status(400).json({
                error: 'Некорректная сумма платежа'
            });
        }

        // Нормализуем телефон
        const normalizedPhone =
            normalizeRuPhoneForYooKassa(
                customer?.phone
            );

        if (!normalizedPhone) {
            return res.status(400).json({
                error: 'Некорректный номер телефона'
            });
        }

        // Для электронного чека ЮKassa нужен корректный email покупателя.
        const normalizedEmail =
            normalizeEmailForYooKassa(
                customer?.email
            );

        if (!normalizedEmail) {
            return res.status(400).json({
                error: 'Укажите корректный email для отправки электронного чека'
            });
        }

        const referralPromo = normalizePromoCode(promoCode);
        const promoRecord = referralPromo ? await getPromo(referralPromo) : null;
        if (promoRecord && !promoRecord.active) {
            return res.status(400).json({ code: 'PROMO_DISABLED', error: 'Промокод отключён' });
        }
        let referralTerms = null;

        if (referralPromo && !promoRecord) {
            const referrer =
                await resolveReferralCode(
                    referralPromo
                );

            if (!referrer) {
                return res.status(400).json({
                    error: 'Персональный промокод не найден'
                });
            }

            const referrerEmail =
                normalizeEmailForYooKassa(
                    referrer.email
                );

            const referrerPhone =
                normalizeRuPhoneForYooKassa(
                    referrer.phone
                );

            if (
                (referrerEmail && referrerEmail === normalizedEmail) ||
                (referrerPhone && referrerPhone === normalizedPhone)
            ) {
                return res.status(400).json({
                    error: 'Свой реферальный промокод использовать нельзя'
                });
            }

            referralTerms =
                await getReferralCheckoutTerms(
                    referralPromo,
                    {
                        email: normalizedEmail,
                        phone: normalizedPhone
                    }
                );

            if (
                referralTerms?.firstOrderOnly &&
                referralTerms?.eligible === false
            ) {
                return res.status(400).json({
                    code: 'REFERRAL_FIRST_ORDER_ONLY',
                    error:
                        'Реферальная скидка действует только на первый заказ'
                });
            }
        }

        const deliveryProvider =
            cleanOrderValue(
                delivery?.provider,
                40
            )
                .toLowerCase();

        if (
            deliveryProvider !== 'saferoute' &&
            deliveryProvider !== 'pickup'
        ) {
            return res.status(400).json({
                code: 'UNSUPPORTED_DELIVERY_PROVIDER',
                error:
                    'СДЭК отключен. Для доставки выберите SafeRoute или самовывоз.'
            });
        }

        if (deliveryProvider === 'saferoute') {
            if (!isSafeRouteConfigured()) {
                return res.status(503).json({
                    code: 'SAFEROUTE_NOT_CONFIGURED',
                    error:
                        'SafeRoute временно недоступен. Попробуйте оформить заказ позже.'
                });
            }

            const safeRouteOrderId =
                cleanSafeRouteReference(
                    delivery?.saferouteOrderId
                );

            const safeRouteCabinetId =
                cleanSafeRouteReference(
                    delivery?.saferouteCabinetId
                );

            if (
                !safeRouteOrderId &&
                !safeRouteCabinetId
            ) {
                return res.status(400).json({
                    code: 'SAFEROUTE_ORDER_REQUIRED',
                    error:
                        'Подтвердите способ доставки в SafeRoute перед оплатой.'
                });
            }

            const safeRoutePrice =
                Number(delivery?.price);

            if (
                !Number.isFinite(safeRoutePrice) ||
                safeRoutePrice <= 0
            ) {
                console.warn(
                    'SafeRoute checkout rejected: invalid delivery price',
                    JSON.stringify({
                        orderId:
                            cleanOrderValue(orderId, 100),
                        price:
                            Number.isFinite(safeRoutePrice)
                                ? safeRoutePrice
                                : null,
                        hasOrderId:
                            Boolean(safeRouteOrderId),
                        hasCabinetId:
                            Boolean(safeRouteCabinetId)
                    })
                );

                return res.status(400).json({
                    code: 'SAFEROUTE_PRICE_INVALID',
                    error:
                        'SafeRoute не передал стоимость доставки. Выберите и подтвердите доставку ещё раз.'
                });
            }
        }

        const pricingWithoutRc =
            calculateAuthoritativeCheckoutPricing({
                items,
                delivery,
                promoCode:
                    referralPromo,
                promoDiscountRate: Number(promoRecord?.discountPercent || 0) / 100,
                referralDiscountRate:
                    Number(
                        referralTerms
                            ?.discountPercent ||
                        0
                    ) / 100,
                rcDiscount:
                    0
            });

        const suppliedRcDiscount =
            Number(
                pricing?.rcDiscount
            );

        const inferredRcDiscount =
            Math.max(
                0,
                Math.round(
                    (
                        pricingWithoutRc.total -
                        clientPaymentAmount
                    )
                )
            );

        let checkoutPricing;

        try {
            checkoutPricing =
                calculateAuthoritativeCheckoutPricing({
                    items,
                    delivery,
                    promoCode:
                        referralPromo,
                    promoDiscountRate: Number(promoRecord?.discountPercent || 0) / 100,
                referralDiscountRate:
                        Number(
                            referralTerms
                                ?.discountPercent ||
                            0
                        ) / 100,
                    rcDiscount:
                        Number.isFinite(
                            suppliedRcDiscount
                        )
                            ? suppliedRcDiscount
                            : inferredRcDiscount
                });
        } catch (pricingError) {
            if (
                pricingError?.code ===
                'RC_DISCOUNT_TOO_HIGH'
            ) {
                return res.status(400).json({
                    code:
                        pricingError.code,
                    error:
                        pricingError.message,
                    rcDiscountMax:
                        pricingError
                            .rcDiscountMax
                });
            }

            throw pricingError;
        }

        const paymentAmount =
            checkoutPricing.total;

        const amountDifference =
            Math.abs(
                paymentAmount -
                clientPaymentAmount
            );

        console.log(
            'RTN checkout pricing:',
            JSON.stringify({
                promo:
                    checkoutPricing
                        .promoCode ||
                    'NONE',
                goodsSubtotal:
                    checkoutPricing
                        .goodsSubtotal,
                percentageDiscount:
                    checkoutPricing
                        .percentageDiscount,
                rcDiscount:
                    checkoutPricing
                        .rcDiscount,
                delivery:
                    checkoutPricing
                        .deliveryPrice,
                clientTotal:
                    clientPaymentAmount,
                serverTotal:
                    paymentAmount,
                corrected:
                    amountDifference >
                    0.01
            })
        );

        const customerFullName =
            String(customer?.name || '')
                .trim()
                .slice(0, 256);

        // Формируем чек
        const receiptItems =
            buildReceiptItems(
                items,
                delivery,
                paymentAmount
            );

        if (!receiptItems.length) {
            return res.status(400).json({
                error: 'Корзина пуста'
            });
        }

        localOrderReference = cleanOrderValue(orderId, 100);
        upsertLocalOrder({
            ...orderFromCheckout({ orderId, amount: paymentAmount, items, customer, delivery, comment, promoCode }),
            paymentStatus: 'creating',
            paid: false
        });

        console.log(
            `YooKassa receipt prepared: order=${String(orderId || 'NO_ID')}, email=yes, phone=yes, items=${receiptItems.length}`
        );

        // До подтвержденной оплаты заказ не отправляем
        // ни в Telegram, ни в Bitrix24, ни в 1С.
        const bitrixDealId = null;

        const paymentData = {
            amount: {
                value:
                    paymentAmount.toFixed(2),
                currency: 'RUB'
            },

            capture: true,

            confirmation: {
                type: 'redirect',
                return_url:
                    `${FRONTEND_URL}/?payment=success`
            },

            description: buildPaymentDescription({
                orderId,
                customerName: customerFullName,
                items
            }),

            metadata: {
                customerName:
                    customer?.name || '',

                customerPhone:
                    normalizedPhone,

                customerEmail:
                    normalizedEmail,

                deliveryMethod:
                    delivery?.method || '',

                deliveryCity:
                    delivery?.city || '',

                deliveryAddress:
                    delivery?.address || '',

                orderId:
                    String(orderId || ''),

                bitrixDealId:
                    bitrixDealId
                        ? String(bitrixDealId)
                        : '',

                promoCode:
                    normalizePromoCode(promoCode),

                saferouteOrderId:
                    cleanSafeRouteReference(
                        delivery?.saferouteOrderId
                    ),

                saferouteCabinetId:
                    cleanSafeRouteReference(
                        delivery?.saferouteCabinetId
                    ),

                saferouteCheckoutSessId:
                    cleanSafeRouteReference(
                        delivery?.saferouteCheckoutSessId
                    )
            },

            receipt: {
                customer: {
                    full_name:
                        customerFullName,

                    email:
                        normalizedEmail,

                    phone:
                        normalizedPhone
                },

                items:
                    receiptItems
            }
        };

        const idempotenceKey =
            crypto.randomUUID();

        const response =
            await axios.post(
                'https://api.yookassa.ru/v3/payments',

                paymentData,

                {
                    auth: {
                        username:
                            YOOKASSA_SHOP_ID,

                        password:
                            YOOKASSA_SECRET_KEY
                    },

                    headers: {
                        'Idempotence-Key':
                            idempotenceKey,

                        'Content-Type':
                            'application/json'
                    },

                    timeout: 15000
                }
            );

        const confirmationUrl =
            response.data
                ?.confirmation
                ?.confirmation_url;

        upsertLocalOrder({
            orderId: localOrderReference,
            paymentId: response.data?.id,
            paymentStatus: response.data?.status || 'pending',
            paid: response.data?.paid === true,
            bitrixDealId: bitrixDealId || null
        });

        if (!confirmationUrl) {
            console.error(
                'YooKassa did not return confirmation_url:',
                response.data
            );

            return res.status(500).json({
                error:
                    'ЮKassa не вернула ссылку на оплату'
            });
        }

        res.json({
            id:
                response.data.id,

            status:
                response.data.status,

            confirmationUrl,

            confirmation:
                response.data.confirmation,

            pricing:
                checkoutPricing,

            bitrixDealId
        });

    } catch (error) {
        if (localOrderReference) {
            try {
                upsertLocalOrder({
                    orderId: localOrderReference,
                    paymentStatus: 'creation_failed',
                    paymentError: cleanOrderValue(error.response?.data?.description || error.message, 1000)
                });
            } catch (storageError) {
                console.error('Local order failure status error:', storageError.message);
            }
        }
        console.error(
            'YooKassa payment error:',
            error.response?.data ||
            error.message
        );

        const yooError =
            error.response?.data;

        const statusCode =
            error.response?.status ||
            500;

        const description =
            yooError?.description ||
            yooError?.parameter ||
            error.message ||
            'Неизвестная ошибка';

        if (
            statusCode === 401 ||
            yooError?.code === 'invalid_credentials'
        ) {
            return res.status(401).json({
                error:
                    'ЮKassa отклонила авторизацию. Проверьте, что YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY относятся к одному и тому же магазину ЮKassa.',

                details: {
                    code:
                        yooError?.code ||
                        'invalid_credentials',

                    description,

                    shopIdMasked:
                        YOOKASSA_SHOP_ID
                            ? `***${String(YOOKASSA_SHOP_ID).slice(-4)}`
                            : null
                }
            });
        }

        res.status(statusCode).json({
            error:
                'Ошибка создания платежа: ' +
                description,

            details:
                yooError ||
                error.message
        });
    }
});


// ============================================================
// 1C:УПРАВЛЕНИЕ ТОРГОВЛЕЙ — COMMERCE ML ORDER EXCHANGE
// ============================================================

const onecSessions = new Map();
const onecSaleDeliveredOrders = new Set();
let onecSaleExportArmed = false;
const ONEC_SESSION_TTL_MS = 60 * 60 * 1000;
const ONEC_COOKIE_NAME = 'RTN1CSESSID';
const ONEC_CATALOG_CAPTURE_DIR =
    process.env.ONEC_CATALOG_CAPTURE_DIR ||
    path.join('/tmp', 'rtn-1c-catalog-capture');
const ONEC_SALE_CAPTURE_DIR =
    process.env.ONEC_SALE_CAPTURE_DIR ||
    path.join('/tmp', 'rtn-1c-sale-capture');

function resetOneCCatalogCapture() {
    fs.rmSync(
        ONEC_CATALOG_CAPTURE_DIR,
        {
            recursive: true,
            force: true
        }
    );

    fs.mkdirSync(
        ONEC_CATALOG_CAPTURE_DIR,
        {
            recursive: true
        }
    );
}

function sanitizeOneCCatalogFilename(value) {
    let decoded = String(value || '').trim();

    try {
        decoded = decodeURIComponent(decoded);
    } catch {
        // Оставляем исходное значение, если 1С прислала не-URL encoded строку.
    }

    decoded =
        decoded.replace(/\\/g, '/');

    const base =
        path.basename(decoded);

    return base
        .replace(/[\x00-\x1f<>:"|?*]/g, '_')
        .slice(0, 220);
}

function saveOneCCatalogChunk(filename, body) {
    const safeName =
        sanitizeOneCCatalogFilename(filename);

    if (!safeName) {
        throw new Error(
            '1С не передала имя файла CommerceML'
        );
    }

    fs.mkdirSync(
        ONEC_CATALOG_CAPTURE_DIR,
        {
            recursive: true
        }
    );

    const target =
        path.join(
            ONEC_CATALOG_CAPTURE_DIR,
            safeName
        );

    const chunk =
        Buffer.isBuffer(body)
            ? body
            : Buffer.from(
                body == null
                    ? ''
                    : String(body),
                'utf8'
            );

    fs.appendFileSync(
        target,
        chunk
    );

    return {
        name:
            safeName,
        bytes:
            fs.statSync(target).size
    };
}

function resetOneCSaleCapture() {
    fs.rmSync(
        ONEC_SALE_CAPTURE_DIR,
        {
            recursive: true,
            force: true
        }
    );

    fs.mkdirSync(
        ONEC_SALE_CAPTURE_DIR,
        {
            recursive: true
        }
    );
}

function saveOneCSaleChunk(filename, body) {
    const safeName =
        sanitizeOneCCatalogFilename(filename);

    if (!safeName) {
        throw new Error(
            '1С не передала имя файла обмена заказами'
        );
    }

    fs.mkdirSync(
        ONEC_SALE_CAPTURE_DIR,
        {
            recursive: true
        }
    );

    const target =
        path.join(
            ONEC_SALE_CAPTURE_DIR,
            safeName
        );

    const chunk =
        Buffer.isBuffer(body)
            ? body
            : Buffer.from(
                body == null
                    ? ''
                    : String(body),
                'utf8'
            );

    fs.appendFileSync(
        target,
        chunk
    );

    return {
        name: safeName,
        bytes:
            fs.statSync(target).size
    };
}

function oneCXmlDecode(value) {
    return String(value || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&')
        .trim();
}

function oneCExtractTag(xml, tagName) {
    const source =
        String(xml || '');

    const name =
        String(tagName || '').trim();

    if (!name) {
        return '';
    }

    const openTag =
        '<' + name + '>';

    const closeTag =
        '</' + name + '>';

    const startIndex =
        source.indexOf(openTag);

    if (startIndex < 0) {
        return '';
    }

    const valueStart =
        startIndex + openTag.length;

    const endIndex =
        source.indexOf(
            closeTag,
            valueStart
        );

    if (endIndex < 0) {
        return '';
    }

    return oneCXmlDecode(
        source
            .slice(
                valueStart,
                endIndex
            )
            .replace(/<[^>]+>/g, '')
    );
}

function oneCExtractRequisite(xml, name) {
    const blocks =
        String(xml || '').match(
            /<ЗначениеРеквизита>[\s\S]*?<\/ЗначениеРеквизита>/gi
        ) || [];

    for (const block of blocks) {
        if (
            oneCExtractTag(
                block,
                'Наименование'
            ) === name
        ) {
            return oneCExtractTag(
                block,
                'Значение'
            );
        }
    }

    return '';
}

function resolveOneCExternalId(oneCId) {
    const raw =
        oneCXmlDecode(
            oneCId
        );

    if (!raw) {
        return '';
    }

    const candidates =
        Array.from(
            new Set(
                [
                    raw,
                    ...raw
                        .split('#')
                        .map(value => value.trim())
                        .filter(Boolean)
                ]
            )
        );

    for (
        const [
            externalId,
            oneCProduct
        ]
        of Object.entries(
            ONEC_PRODUCT_MAP
        )
    ) {
        const mappedId =
            String(
                oneCProduct?.id ||
                ''
            ).trim();

        if (
            mappedId &&
            candidates.includes(
                mappedId
            )
        ) {
            return externalId;
        }
    }

    return '';
}

function extractOneCCatalogStockItems(xml) {
    const source =
        String(xml || '');

    const offerBlocks =
        source.match(
            /<Предложение>[\s\S]*?<\/Предложение>/gi
        ) || [];

    const productBlocks =
        offerBlocks.length
            ? offerBlocks
            : (
                source.match(
                    /<Товар>[\s\S]*?<\/Товар>/gi
                ) || []
            );

    const items = [];
    let withQuantity = 0;
    let mapped = 0;

    for (const block of productBlocks) {
        const rawQuantity =
            oneCExtractTag(
                block,
                'Количество'
            );

        if (rawQuantity === '') {
            continue;
        }

        withQuantity += 1;

        const oneCId =
            oneCExtractTag(
                block,
                'Ид'
            );

        const externalId =
            resolveOneCExternalId(
                oneCId
            );

        if (!externalId) {
            continue;
        }

        mapped += 1;

        const quantity =
            Number(
                String(rawQuantity)
                    .replace(',', '.')
            );

        if (!Number.isFinite(quantity)) {
            continue;
        }

        items.push({
            externalId,
            productName:
                oneCExtractTag(
                    block,
                    'Наименование'
                ),
            gtin:
                oneCExtractTag(
                    block,
                    'Штрихкод'
                ),
            quantity,
            reserved:
                0,
            available:
                Math.max(
                    0,
                    quantity
                ),
            oneCId
        });
    }

    return {
        blocks:
            productBlocks.length,
        withQuantity,
        mapped,
        items
    };
}

async function processOneCCatalogImport(filename) {
    const safeName =
        sanitizeOneCCatalogFilename(
            filename
        );

    if (!safeName) {
        throw new Error(
            '1С не передала имя файла каталога'
        );
    }

    const fullPath =
        path.join(
            ONEC_CATALOG_CAPTURE_DIR,
            safeName
        );

    if (
        !fs.existsSync(fullPath) ||
        !fs.statSync(fullPath).isFile()
    ) {
        throw new Error(
            'Файл каталога 1С не найден на сервере'
        );
    }

    const xml =
        fs.readFileSync(
            fullPath,
            'utf8'
        );

    const parsed =
        extractOneCCatalogStockItems(
            xml
        );

    let stockSync = {
        updated: 0,
        bitrixUpdated: 0,
        bitrixFailed: 0,
        results: []
    };

    if (parsed.items.length) {
        stockSync =
            await syncWarehouseStocks(
                parsed.items,
                {
                    // 1C is the source of truth for inventory.
                    // Bitrix warehouse stock must not be mutated by CommerceML sync.
                    syncBitrix:
                        false
                }
            );
    }

    return {
        file:
            safeName,
        blocks:
            parsed.blocks,
        withQuantity:
            parsed.withQuantity,
        mapped:
            parsed.mapped,
        stockItems:
            parsed.items.length,
        stored:
            Number(
                stockSync.updated ||
                0
            ),
        bitrixUpdated:
            Number(
                stockSync.bitrixUpdated ||
                0
            ),
        bitrixFailed:
            Number(
                stockSync.bitrixFailed ||
                0
            )
    };
}

function getOneCOrderStatus(documentXml) {
    const names = [
        'Статус заказа',
        'Статус',
        'Состояние заказа',
        'Состояние'
    ];

    for (const name of names) {
        const value =
            oneCExtractRequisite(
                documentXml,
                name
            );

        if (value) {
            return value;
        }
    }

    return (
        oneCExtractTag(
            documentXml,
            'Статус'
        ) ||
        ''
    );
}

function oneCBoolean(value) {
    return [
        'true',
        '1',
        'yes',
        'y',
        'да'
    ].includes(
        String(value || '')
            .trim()
            .toLowerCase()
    );
}

function mapOneCStatusToBitrixStage({
    status,
    cancelled
}) {
    if (cancelled) {
        return 'LOSE';
    }

    const normalized =
        String(status || '')
            .trim()
            .toLowerCase()
            .replace(/ё/g, 'е');

    if (!normalized) {
        return '';
    }

    if (
        /отмен|аннулир/.test(
            normalized
        )
    ) {
        return 'LOSE';
    }

    if (
        /сбор|комплект|обработ|резерв/.test(
            normalized
        )
    ) {
        return (
            process.env.BITRIX_STAGE_PICKING ||
            'EXECUTING'
        );
    }

    if (
        /готов.*отгруз|отгруж|реализ/.test(
            normalized
        )
    ) {
        return (
            process.env.BITRIX_STAGE_READY ||
            'FINAL_INVOICE'
        );
    }

    return '';
}

async function findBitrixDealForOneC({
    orderId,
    siteNumber
}) {
    if (orderId) {
        const byOrigin =
            await findExistingBitrixDeal(
                orderId
            );

        if (byOrigin) {
            const deal =
                await bitrixCall(
                    'crm.deal.get',
                    {
                        id:
                            Number(byOrigin)
                    }
                );

            if (deal) {
                return deal;
            }
        }
    }

    if (!siteNumber) {
        return null;
    }

    await syncOrderFieldsToBitrix();

    const deals =
        await bitrixCall(
            'crm.deal.list',
            {
                order: {
                    ID:
                        'ASC'
                },
                filter: {
                    ORIGINATOR_ID:
                        'RTN.PRO',
                    [
                        BITRIX_ORDER_FIELDS
                            .orderNumber
                    ]:
                        String(
                            siteNumber
                        )
                },
                select: [
                    'ID',
                    'ORIGIN_ID',
                    'STAGE_ID',
                    BITRIX_ORDER_FIELDS
                        .orderNumber,
                    BITRIX_ORDER_FIELDS
                        .onecStatus
                ],
                start:
                    0
            }
        );

    return (
        Array.isArray(deals)
            ? deals[0]
            : null
    ) || null;
}

async function syncOneCOrderStatusToBitrix({
    orderId,
    siteNumber,
    documentXml
}) {
    const status =
        getOneCOrderStatus(
            documentXml
        );

    const cancelled =
        oneCBoolean(
            oneCExtractRequisite(
                documentXml,
                'Отменен'
            ) ||
            oneCExtractRequisite(
                documentXml,
                'Отменён'
            )
        ) ||
        /отмен|аннулир/i.test(
            status
        );

    const posted =
        oneCBoolean(
            oneCExtractRequisite(
                documentXml,
                'Проведен'
            )
        );

    const deal =
        await findBitrixDealForOneC({
            orderId,
            siteNumber
        });

    if (!deal) {
        return {
            linked: false,
            changed: false,
            status,
            cancelled,
            posted
        };
    }

    const dealId =
        Number(
            deal?.ID ||
            deal?.id ||
            0
        );

    if (!dealId) {
        return {
            linked: false,
            changed: false,
            status,
            cancelled,
            posted
        };
    }

    await syncOrderFieldsToBitrix();

    const displayStatus =
        status ||
        (
            cancelled
                ? 'Отменен'
                : posted
                    ? 'Проведен'
                    : ''
        );

    const targetStage =
        mapOneCStatusToBitrixStage({
            status:
                displayStatus,
            cancelled
        });

    const currentStage =
        String(
            deal?.STAGE_ID ||
            deal?.stageId ||
            ''
        ).trim();

    const currentOneCStatus =
        String(
            deal?.[
                BITRIX_ORDER_FIELDS
                    .onecStatus
            ] ||
            ''
        ).trim();

    const fields = {};

    if (
        displayStatus &&
        displayStatus !==
            currentOneCStatus
    ) {
        fields[
            BITRIX_ORDER_FIELDS
                .onecStatus
        ] =
            displayStatus;
    }

    if (
        targetStage &&
        targetStage !==
            currentStage
    ) {
        fields.STAGE_ID =
            targetStage;
    }

    if (!Object.keys(fields).length) {
        return {
            linked: true,
            changed: false,
            dealId,
            status:
                displayStatus,
            stage:
                currentStage,
            cancelled,
            posted
        };
    }

    await bitrixCall(
        'crm.deal.update',
        {
            id:
                dealId,
            fields
        }
    );

    try {
        await bitrixCall(
            'crm.timeline.comment.add',
            {
                fields: {
                    ENTITY_ID:
                        dealId,
                    ENTITY_TYPE:
                        'deal',
                    COMMENT:
                        [
                            '🔄 Синхронизация с 1С',
                            displayStatus
                                ? 'Статус 1С: ' +
                                    displayStatus
                                : '',
                            targetStage &&
                            targetStage !== currentStage
                                ? 'Стадия Bitrix: ' +
                                    targetStage
                                : ''
                        ]
                            .filter(Boolean)
                            .join('\n')
                }
            }
        );
    } catch (error) {
        console.warn(
            '1C -> Bitrix timeline warning:',
            error.message
        );
    }

    return {
        linked: true,
        changed: true,
        dealId,
        status:
            displayStatus,
        stage:
            targetStage ||
            currentStage,
        cancelled,
        posted
    };
}

async function processOneCSaleImport(filename) {
    const safeName =
        sanitizeOneCCatalogFilename(filename);

    if (!safeName) {
        throw new Error(
            '1С не передала имя файла для импорта заказов'
        );
    }

    const fullPath =
        path.join(
            ONEC_SALE_CAPTURE_DIR,
            safeName
        );

    if (
        !fs.existsSync(fullPath) ||
        !fs.statSync(fullPath).isFile()
    ) {
        throw new Error(
            'Файл обмена заказами не найден на сервере'
        );
    }

    const xml =
        fs.readFileSync(
            fullPath,
            'utf8'
        );

    const documents =
        xml.match(
            /<Документ>[\s\S]*?<\/Документ>/gi
        ) || [];

    const orders =
        readOrders();

    let linked = 0;
    let bitrixChanged = 0;
    let bitrixLinked = 0;

    for (const documentXml of documents) {
        const siteNumber =
            oneCExtractTag(
                documentXml,
                'Номер'
            );

        if (!siteNumber) {
            continue;
        }

        const existing =
            orders.find(order =>
                String(
                    order.publicOrderNumber ||
                    ''
                ).trim() ===
                    siteNumber ||
                getPublicOrderNumber(
                    order.orderId
                ) ===
                    siteNumber
            );

        const status =
            getOneCOrderStatus(
                documentXml
            );

        const cancelled =
            oneCBoolean(
                oneCExtractRequisite(
                    documentXml,
                    'Отменен'
                ) ||
                oneCExtractRequisite(
                    documentXml,
                    'Отменён'
                )
            ) ||
            /отмен|аннулир/i.test(
                status
            );

        const posted =
            oneCBoolean(
                oneCExtractRequisite(
                    documentXml,
                    'Проведен'
                )
            );

        if (existing?.orderId) {
            upsertLocalOrder({
                orderId:
                    existing.orderId,

                onecDocumentId:
                    oneCExtractTag(
                        documentXml,
                        'Ид'
                    ),

                onecDocumentNumber:
                    oneCExtractRequisite(
                        documentXml,
                        'Номер по 1С'
                    ),

                onecDocumentDate:
                    oneCExtractRequisite(
                        documentXml,
                        'Дата по 1С'
                    ),

                onecPosted:
                    posted,

                onecStatus:
                    status,

                onecCancelled:
                    cancelled,

                onecSyncedAt:
                    new Date().toISOString(),

                onecLastImportFile:
                    safeName
            });

            linked += 1;
        }

        try {
            const synced =
                await syncOneCOrderStatusToBitrix({
                    orderId:
                        existing?.orderId ||
                        '',
                    siteNumber,
                    documentXml
                });

            if (synced.linked) {
                bitrixLinked += 1;
            }

            if (synced.changed) {
                bitrixChanged += 1;
            }
        } catch (error) {
            console.error(
                '1C -> Bitrix order status error:',
                siteNumber,
                error.response?.data ||
                error.message
            );
        }
    }

    return {
        file:
            safeName,
        documents:
            documents.length,
        linked,
        bitrixLinked,
        bitrixChanged
    };
}

function cleanupOneCSessions() {
    const now = Date.now();

    for (const [sessionId, session] of onecSessions.entries()) {
        if (
            !session ||
            now - Number(session.createdAt || 0) >
                ONEC_SESSION_TTL_MS
        ) {
            onecSessions.delete(sessionId);
        }
    }
}

function parseBasicAuth(req) {
    const header =
        String(
            req.get('authorization') ||
            ''
        ).trim();

    const match =
        header.match(/^Basic\s+(.+)$/i);

    if (!match) {
        return null;
    }

    try {
        const decoded =
            Buffer.from(
                match[1],
                'base64'
            ).toString('utf8');

        const separator =
            decoded.indexOf(':');

        if (separator < 0) {
            return null;
        }

        return {
            login:
                decoded.slice(0, separator),

            password:
                decoded.slice(separator + 1)
        };

    } catch {
        return null;
    }
}

function isOneCBasicAuthValid(req) {
    if (
        !ONEC_EXCHANGE_LOGIN ||
        !ONEC_EXCHANGE_PASSWORD
    ) {
        return false;
    }

    const credentials =
        parseBasicAuth(req);

    if (!credentials) {
        return false;
    }

    return (
        secureStringEqual(
            credentials.login,
            ONEC_EXCHANGE_LOGIN
        ) &&
        secureStringEqual(
            credentials.password,
            ONEC_EXCHANGE_PASSWORD
        )
    );
}

function getOneCSessionFromRequest(req) {
    cleanupOneCSessions();

    const cookies =
        String(
            req.get('cookie') ||
            ''
        );

    const entries =
        cookies
            .split(';')
            .map(item => item.trim())
            .filter(Boolean);

    let sessionId = '';

    for (const entry of entries) {
        const separator =
            entry.indexOf('=');

        if (separator < 0) {
            continue;
        }

        const name =
            entry.slice(0, separator).trim();

        if (name !== ONEC_COOKIE_NAME) {
            continue;
        }

        sessionId =
            decodeURIComponent(
                entry.slice(separator + 1).trim()
            );

        break;
    }

    if (!sessionId) {
        return null;
    }

    return (
        onecSessions.get(sessionId) ||
        null
    );
}

function oneCText(res, statusCode, body) {
    return res
        .status(statusCode)
        .type('text/plain; charset=utf-8')
        .send(String(body || ''));
}

function oneCEmptyCommerceMl(cmlVersion = '2.07') {
    const now =
        new Date()
            .toISOString()
            .replace(/\.\d{3}Z$/, '');

    const requestedVersion =
        String(cmlVersion || '').trim();

    const version =
        ['2.07', '2.08', '2.10'].includes(
            requestedVersion
        )
            ? requestedVersion
            : '2.07';

    const namespace =
        ['2.08', '2.10'].includes(version)
            ? 'urn:1C.ru:commerceml_210'
            : 'urn:1C.ru:commerceml_2';

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<КоммерческаяИнформация xmlns="${namespace}" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ВерсияСхемы="${version}" ДатаФормирования="${now}">`,
        '</КоммерческаяИнформация>'
    ].join('\n');
}


const ONEC_CATALOG_ID =
    'acbfbaa2-5baa-4aa7-91f0-7205d37bc576';

const ONEC_PRODUCT_MAP = {
    'whey-caramel': {
        id: '4d7485e3-8f66-11f1-8faa-7cc2552d3155',
        name: 'RHINO TECH NUTRITION Протеин 900 г Соленая карамель'
    },
    'whey-lemon': {
        id: '4d7485e4-8f66-11f1-8faa-7cc2552d3155',
        name: 'Напиток растворимый "ВЕЙ ПРО" ("Whey Protein") со вкусом "Лимонный мусс" 900 г'
    },
    'whey-raspberry': {
        id: '1eceae1f-8f7c-11f1-8faa-7cc2552d3155',
        name: 'RHINO TECH NUTRITION Протеин 900 г Малина в белом шоколаде'
    },
    'mass-choco': {
        id: '1eceae23-8f7c-11f1-8faa-7cc2552d3155',
        name: 'Гейнер, шоколад, 3000 г'
    },
    'mass-caramel': {
        id: '1eceae20-8f7c-11f1-8faa-7cc2552d3155',
        name: 'Напиток растворимый "Гейнер" ("Gainer") со вкусом солёная карамель'
    },
    'mass-lemon': {
        id: '1eceae21-8f7c-11f1-8faa-7cc2552d3155',
        name: 'Напиток растворимый "Гейнер" ("Gainer") со вкусом лимонный мусс 3000 г'
    },
    'mass-raspberry': {
        id: '1eceae22-8f7c-11f1-8faa-7cc2552d3155',
        name: 'Напиток растворимый "Гейнер" ("Gainer") со вкусом белый шоколад с малиной 3000 г'
    },
    'bcaa-wildberries': {
        id: '1eceae27-8f7c-11f1-8faa-7cc2552d3155',
        name: 'RHINO TECH NUTRITION БЦАА 300 г Лесные ягоды'
    },
    'bcaa-lime': {
        id: '1eceae2b-8f7c-11f1-8faa-7cc2552d3155',
        name: 'БЦАА 300 г Лимон-лайм'
    },
    'bcaa-grapefruit': {
        id: '1eceae2c-8f7c-11f1-8faa-7cc2552d3155',
        name: 'RHINO TECH NUTRITION БЦАА 300 г Грейпфрут'
    },
    'bcaa-currant': {
        id: '1eceae2d-8f7c-11f1-8faa-7cc2552d3155',
        name: 'БЦАА 300 г Черная смородина'
    },
    'arg-wildberries': {
        id: '1eceae31-8f7c-11f1-8faa-7cc2552d3155',
        name: 'Аргинин ААКГ 150 г Лесные ягоды'
    },
    'arg-lime': {
        id: '365e5275-903e-11f1-8faa-7cc2552d3155',
        name: 'Аргинин ААКГ 150 г Лимон-лайм'
    },
    'arg-grapefruit': {
        id: '365e5276-903e-11f1-8faa-7cc2552d3155',
        name: 'Аргинин ААКГ 150 г Грейпфрут'
    },
    'arg-currant': {
        id: '365e5277-903e-11f1-8faa-7cc2552d3155',
        name: 'Аргинин ААКГ 150 г Черная смородина'
    },
    'pre-cola': {
        id: '365e527b-903e-11f1-8faa-7cc2552d3155',
        name: 'Rhino Fury Мармеладная кола'
    },
    'pre-orange': {
        id: '365e527c-903e-11f1-8faa-7cc2552d3155',
        name: 'Rhino Fury Апельсин 225 г'
    },
    'pre-bubblegum': {
        id: '365e527d-903e-11f1-8faa-7cc2552d3155',
        name: 'Rhino Fury Бабл Гам'
    },
    'creatine-neutral': {
        id: '365e5281-903e-11f1-8faa-7cc2552d3155',
        name: 'Креатин 300 г'
    },
    'creatine-orange': {
        id: '365e5282-903e-11f1-8faa-7cc2552d3155',
        name: 'Креатин Апельсин 300 г'
    },
    'creatine-wildberries': {
        id: '365e5283-903e-11f1-8faa-7cc2552d3155',
        name: 'Креатин Лесные ягоды 300 г'
    },
    'creatine-apple': {
        id: '365e5284-903e-11f1-8faa-7cc2552d3155',
        name: 'Креатин Яблоко 300 г'
    },
    'amylo-neutral': {
        id: '365e5288-903e-11f1-8faa-7cc2552d3155',
        name: 'Амилопектин 1000 г'
    },
    'magnesium-caps': {
        id: '365e528c-903e-11f1-8faa-7cc2552d3155',
        name: 'Магний глицинат 120 капс'
    },
    'chondro-caps': {
        id: '365e5290-903e-11f1-8faa-7cc2552d3155',
        name: 'Хондропротектор 120 капс'
    },
    'omega3-caps': {
        id: '365e5294-903e-11f1-8faa-7cc2552d3155',
        name: 'Омега-3 90 капс'
    }
};

// No substitute for BCAA watermelon is verified in the 1C catalogue.
// Keep unmapped flavours blocked instead of exporting a different SKU.
const ONEC_BITRIX_PRODUCT_NAME_ALIASES = new Map();

function oneCExternalIdFromBitrixProductName(name) {
    const normalized =
        normalizeProductText(name);

    return (
        ONEC_BITRIX_PRODUCT_NAME_ALIASES.get(
            normalized
        ) ||
        ''
    );
}

function oneCXmlEscape(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function oneCMoney(value) {
    return Math.max(
        0,
        Number(value || 0)
    ).toFixed(2);
}

function oneCDateTimeParts(value) {
    const source =
        value
            ? new Date(value)
            : new Date();

    const date =
        Number.isNaN(source.getTime())
            ? new Date()
            : source;

    const moscow =
        new Date(
            date.getTime() +
            3 * 60 * 60 * 1000
        );

    const pad = part =>
        String(part).padStart(2, '0');

    return {
        date:
            [
                moscow.getUTCFullYear(),
                pad(moscow.getUTCMonth() + 1),
                pad(moscow.getUTCDate())
            ].join('-'),

        time:
            [
                pad(moscow.getUTCHours()),
                pad(moscow.getUTCMinutes()),
                pad(moscow.getUTCSeconds())
            ].join(':')
    };
}

function oneCCustomerId(customer = {}) {
    const source =
        [
            normalizeBitrixPhone(
                customer.phone
            ),
            String(
                customer.email || ''
            ).trim().toLowerCase(),
            String(
                customer.name || ''
            ).trim()
        ].join('|');

    return (
        'RTN-CUSTOMER-' +
        crypto
            .createHash('sha256')
            .update(source)
            .digest('hex')
            .slice(0, 24)
    );
}

function oneCContactXml(type, value) {
    const normalized =
        String(value || '').trim();

    if (!normalized) {
        return '';
    }

    return [
        '<Контакт>',
        `<Тип>${oneCXmlEscape(type)}</Тип>`,
        `<Значение>${oneCXmlEscape(normalized)}</Значение>`,
        '</Контакт>'
    ].join('');
}

function buildOneCOrderFromPaymentReceipt(payment, receipt) {
    const metadata =
        payment?.metadata || {};

    const orderId =
        String(
            metadata.orderId ||
            payment?.id ||
            ''
        ).trim();

    if (!orderId) {
        throw new Error(
            'У платежа нет orderId для 1С'
        );
    }

    const rawItems =
        Array.isArray(receipt?.items)
            ? receipt.items
            : [];

    const lines = [];
    let calculatedTotal = 0;

    for (const receiptItem of rawItems) {
        const description =
            String(
                receiptItem?.description ||
                ''
            ).trim();

        const quantity =
            Math.max(
                1,
                Number(
                    receiptItem?.quantity ||
                    1
                )
            );

        const unitPrice =
            Math.max(
                0,
                Number(
                    receiptItem?.amount?.value ||
                    0
                )
            );

        const lineTotal =
            Number(
                (
                    unitPrice *
                    quantity
                ).toFixed(2)
            );

        const isDelivery =
            receiptItem?.payment_subject ===
                'service' ||
            normalizeProductText(
                description
            ).startsWith(
                'ДОСТАВКА'
            );

        if (isDelivery) {
            lines.push({
                id:
                    'ORDER_DELIVERY',
                catalogId:
                    '',
                name:
                    description ||
                    'Доставка заказа',
                quantity,
                unitPrice,
                total:
                    lineTotal,
                type:
                    'Услуга'
            });

            calculatedTotal +=
                lineTotal;

            continue;
        }

        const rtnProduct =
            rtnProductFromReceiptDescription(
                description
            );

        if (!rtnProduct) {
            throw new Error(
                `Не удалось сопоставить позицию чека с RTN: ${description}`
            );
        }

        const mapped =
            ONEC_PRODUCT_MAP[
                rtnProduct.externalId
            ];

        if (!mapped) {
            throw new Error(
                `Нет GUID 1С для товара RTN ${rtnProduct.externalId}`
            );
        }

        const existingLine =
            lines.find(
                line =>
                    line.type === 'Товар' &&
                    line.id === mapped.id &&
                    Math.abs(
                        Number(line.unitPrice) -
                        unitPrice
                    ) < 0.0001
            );

        if (existingLine) {
            existingLine.quantity +=
                quantity;

            existingLine.total =
                Number(
                    (
                        existingLine.total +
                        lineTotal
                    ).toFixed(2)
                );
        } else {
            lines.push({
                id:
                    mapped.id,
                catalogId:
                    ONEC_CATALOG_ID,
                name:
                    mapped.name,
                quantity,
                unitPrice,
                total:
                    lineTotal,
                type:
                    'Товар'
            });
        }

        calculatedTotal +=
            lineTotal;
    }

    const amount =
        Math.max(
            0,
            Number(
                payment?.amount?.value ||
                0
            )
        );

    if (
        Math.abs(
            calculatedTotal -
            amount
        ) > 0.01
    ) {
        throw new Error(
            `Сумма строк 1С не совпадает с платежом: ${calculatedTotal} != ${amount}`
        );
    }

    const customer = {
        name:
            String(
                metadata.customerName ||
                'Покупатель RTN.PRO'
            ).trim(),

        phone:
            String(
                metadata.customerPhone ||
                ''
            ).trim(),

        email:
            String(
                metadata.customerEmail ||
                ''
            ).trim().toLowerCase(),

        address:
            String(
                metadata.deliveryAddress ||
                ''
            ).trim(),

        city:
            String(
                metadata.deliveryCity ||
                ''
            ).trim()
    };

    const created =
        oneCDateTimeParts(
            payment?.created_at
        );

    const paid =
        oneCDateTimeParts(
            payment?.captured_at ||
            payment?.created_at
        );

    return {
        orderId,
        publicNumber:
            getPublicOrderNumber(
                orderId
            ),
        date:
            created.date,
        time:
            created.time,
        paidDate:
            paid.date,
        paidTime:
            paid.time,
        amount,
        customer,
        customerId:
            oneCCustomerId(customer),
        deliveryMethod:
            String(
                metadata.deliveryMethod ||
                ''
            ).trim(),
        fulfillment: {
            store:
                String(
                    metadata.originStore ||
                    RTN_FULFILLMENT_STORE
                ).trim(),
            city:
                String(
                    metadata.originCity ||
                    RTN_FULFILLMENT_CITY
                ).trim(),
            address:
                String(
                    metadata.originAddress ||
                    RTN_FULFILLMENT_ADDRESS
                ).trim()
        },
        promoCode:
            normalizePromoCode(
                metadata.promoCode
            ),
        paymentId:
            String(
                payment?.id ||
                ''
            ).trim(),
        yooKassaReceipt: {
            id:
                String(
                    receipt?.id ||
                    ''
                ).trim(),
            status:
                String(
                    receipt?.status ||
                    ''
                ).trim(),
            type:
                String(
                    receipt?.type ||
                    ''
                ).trim(),
            registeredAt:
                String(
                    receipt?.registered_at ||
                    ''
                ).trim(),
            fiscalDocumentNumber:
                String(
                    receipt?.fiscal_document_number ||
                    ''
                ).trim(),
            fiscalStorageNumber:
                String(
                    receipt?.fiscal_storage_number ||
                    ''
                ).trim(),
            fiscalAttribute:
                String(
                    receipt?.fiscal_attribute ||
                    ''
                ).trim()
        },
        lines
    };
}

function oneCExchangeDateTime(date, time) {
    const rawDate =
        String(date || '').trim();

    const rawTime =
        String(time || '00:00:00').trim() ||
        '00:00:00';

    const match =
        rawDate.match(
            /^(\d{4})-(\d{2})-(\d{2})$/
        );

    if (!match) {
        return [rawDate, rawTime]
            .filter(Boolean)
            .join(' ');
    }

    return (
        match[3] +
        '.' +
        match[2] +
        '.' +
        match[1] +
        ' ' +
        rawTime
    );
}

// Controlled CommerceML mode: all shop orders use the existing 1C retail partner.
// Keep this opt-in until the 1C counterpart mapping is verified and a backup exists.
let rtnOrdersExchange;
function getRtnOrdersExchange() {
    if (!rtnOrdersExchange) rtnOrdersExchange = require('./rtn-onec-runtime').createRuntime({
        getPool: require('./db').getPool,
        bitrixCall,
        orderFile: ORDER_DATA_FILE,
        config: {
            newPaidAfter: String(process.env.ONEC_NEW_PAID_AFTER || '2026-10-20T09:35:00Z').trim(),
            productMap: ONEC_PRODUCT_MAP,
            catalogId: ONEC_CATALOG_ID,
            // Production mapping must be verified against the 1C catalog.
            deliveryId: String(process.env.ONEC_DELIVERY_ITEM_ID || '').trim(),
            deliveryCatalogId: String(process.env.ONEC_DELIVERY_CATALOG_ID || ONEC_CATALOG_ID).trim(),
            retailEnabled: ONEC_RETAIL_CUSTOMER_ENABLED,
            retailId: ONEC_RETAIL_CUSTOMER_ID,
            fulfillment: { store: RTN_FULFILLMENT_STORE, city: RTN_FULFILLMENT_CITY, address: RTN_FULFILLMENT_ADDRESS }
        }
    });
    return rtnOrdersExchange;
}

const ONEC_RETAIL_CUSTOMER_ENABLED =
    String(process.env.ONEC_RETAIL_CUSTOMER_ENABLED || '').trim().toLowerCase() === 'true';
const ONEC_RETAIL_CUSTOMER_ID =
    normalizeEnvValue(process.env.ONEC_RETAIL_CUSTOMER_ID || '');
const ONEC_RETAIL_CUSTOMER_NAME = 'Розничный покупатель';

function oneCOrderXml(order) {
    if (ONEC_RETAIL_CUSTOMER_ENABLED && !ONEC_RETAIL_CUSTOMER_ID) {
        throw new Error('ONEC_RETAIL_CUSTOMER_ID required for retail customer export');
    }
    const retailCustomer = ONEC_RETAIL_CUSTOMER_ENABLED;
    const commerceCustomerId = retailCustomer ? ONEC_RETAIL_CUSTOMER_ID : order.customerId;
    const commerceCustomerName = retailCustomer ? ONEC_RETAIL_CUSTOMER_NAME : order.customer.name;
    const customerContacts =
        [
            oneCContactXml(
                'Телефон мобильный',
                order.customer.phone
            ),
            oneCContactXml(
                'Почта',
                order.customer.email
            )
        ].join('');

    const addressXml =
        !retailCustomer && order.customer.address
            ? [
                '<Адрес>',
                `<Представление>${oneCXmlEscape(order.customer.address)}</Представление>`,
                order.customer.city
                    ? [
                        '<АдресноеПоле>',
                        '<Тип>Город</Тип>',
                        `<Значение>${oneCXmlEscape(order.customer.city)}</Значение>`,
                        '</АдресноеПоле>'
                    ].join('')
                    : '',
                '</Адрес>'
            ].join('')
            : '';

    const itemsXml =
        order.lines
            .map(item => [
                '<Товар>',
                `<Ид>${oneCXmlEscape(item.id)}</Ид>`,
                item.catalogId
                    ? `<ИдКаталога>${oneCXmlEscape(item.catalogId)}</ИдКаталога>`
                    : '',
                `<Наименование>${oneCXmlEscape(item.name)}</Наименование>`,
                '<БазоваяЕдиница Код="796" НаименованиеПолное="Штука" МеждународноеСокращение="PCE">шт</БазоваяЕдиница>',
                `<ЦенаЗаЕдиницу>${oneCMoney(item.unitPrice)}</ЦенаЗаЕдиницу>`,
                `<Количество>${Number(item.quantity).toFixed(3)}</Количество>`,
                `<Сумма>${oneCMoney(item.total)}</Сумма>`,
                '<ЗначенияРеквизитов>',
                '<ЗначениеРеквизита>',
                '<Наименование>ВидНоменклатуры</Наименование>',
                `<Значение>${oneCXmlEscape(item.type)}</Значение>`,
                '</ЗначениеРеквизита>',
                '<ЗначениеРеквизита>',
                '<Наименование>ТипНоменклатуры</Наименование>',
                `<Значение>${oneCXmlEscape(item.type)}</Значение>`,
                '</ЗначениеРеквизита>',
                '</ЗначенияРеквизитов>',
                '</Товар>'
            ].join(''))
            .join('');

    const requisites = [
        ['Дата оплаты', oneCExchangeDateTime(order.paidDate, order.paidTime)],
        ['Номер платежного документа', order.paymentId],
        ['Чек ЮKassa', order.yooKassaReceipt?.id],
        ['Статус чека ЮKassa', order.yooKassaReceipt?.status],
        ['Тип чека ЮKassa', order.yooKassaReceipt?.type],
        ['Дата регистрации чека', order.yooKassaReceipt?.registeredAt],
        ['Номер фискального документа', order.yooKassaReceipt?.fiscalDocumentNumber],
        ['Номер фискального накопителя', order.yooKassaReceipt?.fiscalStorageNumber],
        ['Фискальный признак документа', order.yooKassaReceipt?.fiscalAttribute],
        ['Метод оплаты', 'ЮKassa'],
        ['Метод оплаты ИД', 'yookassa'],
        ['Оплачено', 'true'],
        ['Заказ оплачен', 'true'],
        ['Доставка разрешена', 'true'],
        ['Отменен', 'false'],
        ['Статус заказа', 'Оплачен'],
        ['Способ доставки', order.deliveryMethod],
        ['Адрес доставки', order.customer.address],
        ['Склад отгрузки', order.fulfillment?.store],
        ['Город отгрузки', order.fulfillment?.city],
        ['Адрес отгрузки', order.fulfillment?.address],
        ['Промокод', order.promoCode],
        ['RTN orderId', order.orderId],
        ['Дата заказа на сайте', oneCExchangeDateTime(order.date, order.time)],
        ...(retailCustomer ? [
            ['ФИО получателя', order.customer.name],
            ['Телефон получателя', order.customer.phone],
            ['Email получателя', order.customer.email]
        ] : []),
        ['Номер заказа на сайте', order.publicNumber]
    ]
        .filter(([, value]) =>
            String(
                value == null
                    ? ''
                    : value
            ).trim()
        )
        .map(([name, value]) => [
            '<ЗначениеРеквизита>',
            `<Наименование>${oneCXmlEscape(name)}</Наименование>`,
            `<Значение>${oneCXmlEscape(value)}</Значение>`,
            '</ЗначениеРеквизита>'
        ].join(''))
        .join('');

    return [
        '<Документ>',
        `<Ид>${oneCXmlEscape(order.orderId)}</Ид>`,
        `<Номер>${oneCXmlEscape(order.publicNumber)}</Номер>`,
        `<Дата>${oneCXmlEscape(order.date)}</Дата>`,
        '<ХозОперация>Заказ товара</ХозОперация>',
        '<Роль>Продавец</Роль>',
        '<Валюта>RUB</Валюта>',
        '<Курс>1</Курс>',
        `<Сумма>${oneCMoney(order.amount)}</Сумма>`,
        '<Контрагенты>',
        '<Контрагент>',
        `<Ид>${oneCXmlEscape(commerceCustomerId)}</Ид>`,
        `<Наименование>${oneCXmlEscape(commerceCustomerName)}</Наименование>`,
        '<Роль>Покупатель</Роль>',
        `<ПолноеНаименование>${oneCXmlEscape(commerceCustomerName)}</ПолноеНаименование>`,
        addressXml,
        !retailCustomer && customerContacts
            ? `<Контакты>${customerContacts}</Контакты>`
            : '',
        '</Контрагент>',
        '</Контрагенты>',
        `<Время>${oneCXmlEscape(order.time)}</Время>`,
        `<Комментарий>${oneCXmlEscape(
            [
                'Заказ RTN.PRO',
                order.promoCode
                    ? `Промокод: ${order.promoCode}`
                    : '',
                order.deliveryMethod
                    ? `Доставка: ${order.deliveryMethod}`
                    : '',
                ...(retailCustomer ? [
                    `Получатель: ${order.customer.name || ''}`,
                    `Телефон: ${order.customer.phone || ''}`,
                    `Email: ${order.customer.email || ''}`,
                    `Адрес: ${order.customer.address || ''}`,
                    `Город: ${order.customer.city || ''}`,
                    `Сумма: ${oneCMoney(order.amount)} RUB`,
                    `Оплата: ${order.paymentId || ''}`,
                    `Статус оплаты: оплачено`,
                    `Заказ на сайте: ${order.publicNumber || ''}`
                ] : [])
            ].filter(Boolean).join('. ')
        )}</Комментарий>`,
        `<Товары>${itemsXml}</Товары>`,
        `<ЗначенияРеквизитов>${requisites}</ЗначенияРеквизитов>`,
        '</Документ>'
    ].join('');
}

function oneCPaymentXml(order) {
    const customerContacts =
        [
            oneCContactXml(
                'Телефон мобильный',
                order.customer?.phone
            ),
            oneCContactXml(
                'Почта',
                order.customer?.email
            )
        ].join('');

    // УТ 11 импортирует онлайн-оплату через тот же CommerceML-диалект,
    // который используется обменом с интернет-магазином. Важны не только
    // ХозОперация/Основание, но и служебные поля документа и реквизиты
    // платежной системы.
    const paymentRequisites = [
        ['Проведен', 'true'],
        ['Отменен', 'false'],
        ['Оплачен', 'true'],
        ['Заказ оплачен', 'true'],
        ['Дата оплаты', oneCExchangeDateTime(order.paidDate, order.paidTime)],
        ['Номер платежного документа', order.paymentId],
        ['Вид операции', 'Эквайринг'],
        ['Метод оплаты', 'ЮKassa'],
        ['Метод оплаты ИД', 'yookassa'],
        ['Сайт', 'RTN.PRO'],
        ['Чек ЮKassa', order.yooKassaReceipt?.id],
        ['Статус чека ЮKassa', order.yooKassaReceipt?.status],
        ['Тип чека ЮKassa', order.yooKassaReceipt?.type],
        ['Дата регистрации чека', order.yooKassaReceipt?.registeredAt],
        ['Номер фискального документа', order.yooKassaReceipt?.fiscalDocumentNumber],
        ['Номер фискального накопителя', order.yooKassaReceipt?.fiscalStorageNumber],
        ['Фискальный признак документа', order.yooKassaReceipt?.fiscalAttribute]
    ]
        .filter(([, value]) =>
            String(
                value == null
                    ? ''
                    : value
            ).trim()
        )
        .map(([name, value]) => [
            '<ЗначениеРеквизита>',
            '<Наименование>' + oneCXmlEscape(name) + '</Наименование>',
            '<Значение>' + oneCXmlEscape(value) + '</Значение>',
            '</ЗначениеРеквизита>'
        ].join(''))
        .join('');

    const paymentDate =
        oneCXmlEscape(order.paidDate);

    return [
        '<Документ>',
        '<Ид>' + oneCXmlEscape(order.paymentId) + '</Ид>',
        '<НомерВерсии>1</НомерВерсии>',
        '<ПометкаУдаления>false</ПометкаУдаления>',
        '<Номер>' + oneCXmlEscape(order.paymentId) + '</Номер>',
        '<Номер1С></Номер1С>',
        '<Дата>' + paymentDate + '</Дата>',
        '<Дата1С>' + paymentDate + '</Дата1С>',
        '<Время>' + oneCXmlEscape(order.paidTime || '00:00:00') + '</Время>',
        // Для входящего CommerceML используем стандартную операцию оплаты.
        // УТ преобразует ее в эквайринговую операцию по сопоставлению
        // "Метод оплаты ИД" -> эквайринговый терминал.
        '<ХозОперация>Выплата безналичных денег</ХозОперация>',
        '<Контрагенты>',
        '<Контрагент>',
        '<Ид>' + oneCXmlEscape(order.customerId) + '</Ид>',
        '<Наименование>' + oneCXmlEscape(order.customer?.name || 'Покупатель RTN.PRO') + '</Наименование>',
        '<ПолноеНаименование>' + oneCXmlEscape(order.customer?.name || 'Покупатель RTN.PRO') + '</ПолноеНаименование>',
        '<Роль>Покупатель</Роль>',
        customerContacts
            ? '<Контакты>' + customerContacts + '</Контакты>'
            : '',
        '</Контрагент>',
        '</Контрагенты>',
        '<Валюта>RUB</Валюта>',
        '<Курс>1</Курс>',
        '<Сумма>' + oneCMoney(order.amount) + '</Сумма>',
        '<Основание>' + oneCXmlEscape(order.orderId) + '</Основание>',
        '<Роль>Продавец</Роль>',
        '<Комментарий>' + oneCXmlEscape(
            [
                'Оплата ЮKassa RTN.PRO',
                'payment_id=' + order.paymentId,
                order.yooKassaReceipt?.id
                    ? 'receipt_id=' + order.yooKassaReceipt.id
                    : ''
            ].filter(Boolean).join('; ')
        ) + '</Комментарий>',
        '<ЗначенияРеквизитов>' + paymentRequisites + '</ЗначенияРеквизитов>',
        order.yooKassaReceipt?.id
            ? [
                '<ИнформацияОЧеках>',
                '<ИнформацияОЧеке>',
                '<Ид>' + oneCXmlEscape(order.yooKassaReceipt.id) + '</Ид>',
                '<ЗначенияСвойств>',
                '<ЗначениеСвойства><Наименование>Статус</Наименование><Значение>' + oneCXmlEscape(order.yooKassaReceipt.status || '') + '</Значение></ЗначениеСвойства>',
                '<ЗначениеСвойства><Наименование>Дата регистрации</Наименование><Значение>' + oneCXmlEscape(order.yooKassaReceipt.registeredAt || '') + '</Значение></ЗначениеСвойства>',
                '<ЗначениеСвойства><Наименование>ФН</Наименование><Значение>' + oneCXmlEscape(order.yooKassaReceipt.fiscalStorageNumber || '') + '</Значение></ЗначениеСвойства>',
                '<ЗначениеСвойства><Наименование>ФД</Наименование><Значение>' + oneCXmlEscape(order.yooKassaReceipt.fiscalDocumentNumber || '') + '</Значение></ЗначениеСвойства>',
                '<ЗначениеСвойства><Наименование>ФПД</Наименование><Значение>' + oneCXmlEscape(order.yooKassaReceipt.fiscalAttribute || '') + '</Значение></ЗначениеСвойства>',
                '</ЗначенияСвойств>',
                '</ИнформацияОЧеке>',
                '</ИнформацияОЧеках>'
            ].join('')
            : '',
        '</Документ>'
    ].join('');
}

function oneCPaymentsCommerceMl(
    orders,
    cmlVersion = '2.07'
) {
    const now =
        new Date()
            .toISOString()
            .replace(/\.\d{3}Z$/, '');

    const requestedVersion =
        String(cmlVersion || '').trim();

    const version =
        ['2.07', '2.08', '2.10'].includes(
            requestedVersion
        )
            ? requestedVersion
            : '2.07';

    const namespace =
        ['2.08', '2.10'].includes(version)
            ? 'urn:1C.ru:commerceml_210'
            : 'urn:1C.ru:commerceml_2';

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<КоммерческаяИнформация xmlns="' + namespace + '" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ВерсияСхемы="' + version + '" ДатаФормирования="' + now + '">',
        orders
            .map(oneCPaymentXml)
            .join(''),
        '</КоммерческаяИнформация>'
    ].join('');
}

function oneCOrdersCommerceMl(
    orders,
    cmlVersion = '2.07'
) {
    const now =
        new Date()
            .toISOString()
            .replace(/\.\d{3}Z$/, '');

    const requestedVersion =
        String(cmlVersion || '').trim();

    const version =
        ['2.07', '2.08', '2.10'].includes(
            requestedVersion
        )
            ? requestedVersion
            : '2.07';

    const namespace =
        ['2.08', '2.10'].includes(version)
            ? 'urn:1C.ru:commerceml_210'
            : 'urn:1C.ru:commerceml_2';

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        `<КоммерческаяИнформация xmlns="${namespace}" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ВерсияСхемы="${version}" ДатаФормирования="${now}">`,
        ...orders.map(
            order =>
                oneCOrderXml(order)
        ),
        '</КоммерческаяИнформация>'
    ].join('\n');
}

async function buildOneCTestOrderCommerceMl(
    cmlVersion = '2.07'
) {
    if (!onecSaleTestOrderId) {
        throw new Error(
            'onecSaleTestOrderId не задан; массовая выгрузка намеренно заблокирована'
        );
    }

    const [
        paymentResult,
        receiptResult
    ] = await Promise.all([
        fetchAllYooKassaPayments(),
        fetchAllYooKassaReceipts()
    ]);

    const payment =
        paymentResult.payments.find(
            candidate =>
                String(
                    candidate?.metadata?.orderId ||
                    ''
                ).trim() ===
                    onecSaleTestOrderId &&
                candidate?.status ===
                    'succeeded' &&
                candidate?.paid ===
                    true &&
                Number(
                    candidate?.refunded_amount?.value ||
                    0
                ) <= 0
        );

    if (!payment) {
        throw new Error(
            `Оплаченный невозвращенный заказ ${onecSaleTestOrderId} не найден в ЮKassa`
        );
    }

    const receipt =
        receiptResult.receipts.find(
            candidate =>
                candidate?.type ===
                    'payment' &&
                candidate?.status ===
                    'succeeded' &&
                String(
                    candidate?.payment_id ||
                    ''
                ) ===
                    String(
                        payment.id
                    )
        );

    if (!receipt) {
        throw new Error(
            `Фискальный чек заказа ${onecSaleTestOrderId} не найден`
        );
    }

    const order =
        buildOneCOrderFromPaymentReceipt(
            payment,
            receipt
        );

    return {
        order,
        xml:
            oneCOrdersCommerceMl(
                [order],
                cmlVersion
            )
    };
}


async function listBitrixPaidRtnDeals() {
    await syncOrderFieldsToBitrix();

    const paidStatusId =
        await ensureBitrixEnumOption({
            entity:
                'deal',
            fieldName:
                BITRIX_ORDER_FIELDS.paymentStatus,
            value:
                'Оплачен',
            xmlPrefix:
                'RTN_PAYMENT_STATUS'
        });

    const deals =
        await bitrixCall(
            'crm.deal.list',
            {
                order: {
                    DATE_CREATE:
                        'ASC'
                },
                filter: {
                    ORIGINATOR_ID:
                        'RTN.PRO'
                },
                select: [
                    'ID',
                    'TITLE',
                    'ORIGIN_ID',
                    'OPPORTUNITY',
                    'DATE_CREATE',
                    'BEGINDATE',
                    'CONTACT_ID',
                    'STAGE_ID',
                    BITRIX_ORDER_FIELDS.orderNumber,
                    BITRIX_ORDER_FIELDS.deliveryAddress,
                    BITRIX_ORDER_FIELDS.deliveryCost,
                    BITRIX_ORDER_FIELDS.paymentStatus,
                    BITRIX_ORDER_FIELDS.onecExportedAt,
                    BITRIX_ORDER_FIELDS.onecPaymentSyncedAt,
                    BITRIX_ORDER_FIELDS.onecPaymentDocumentSyncedAt,
                    BITRIX_ORDER_FIELDS.onecReceiptSyncedAt
                ],
                start: 0
            }
        );

    const paidStageIds =
        new Set(
            [
                BITRIX_STAGE_PAID,
                'EXECUTING',
                'UC_X6BQYM'
            ]
                .map(value =>
                    String(value || '').trim()
                )
                .filter(Boolean)
        );

    return (
        Array.isArray(deals)
            ? deals
            : []
    ).filter(deal => {
        const stageId =
            String(
                deal?.STAGE_ID ||
                deal?.stageId ||
                ''
            ).trim();

        const paymentStatus =
            String(
                deal?.[
                    BITRIX_ORDER_FIELDS.paymentStatus
                ] || ''
            ).trim();

        return (
            paidStageIds.has(stageId) ||
            (
                paidStatusId &&
                paymentStatus ===
                    String(paidStatusId)
            )
        );
    });
}

async function getBitrixContactForOneC(contactId) {
    if (!Number(contactId)) {
        return {
            name:
                'Покупатель RTN.PRO',
            phone:
                '',
            email:
                ''
        };
    }

    const contact =
        await bitrixCall(
            'crm.contact.get',
            {
                id:
                    Number(contactId)
            }
        );

    const name =
        [
            contact?.LAST_NAME,
            contact?.NAME,
            contact?.SECOND_NAME
        ]
            .filter(Boolean)
            .join(' ')
            .trim() ||
        'Покупатель RTN.PRO';

    const phone =
        Array.isArray(
            contact?.PHONE
        )
            ? String(
                contact.PHONE[0]?.VALUE ||
                ''
            ).trim()
            : '';

    const email =
        Array.isArray(
            contact?.EMAIL
        )
            ? String(
                contact.EMAIL[0]?.VALUE ||
                ''
            )
                .trim()
                .toLowerCase()
            : '';

    return {
        name,
        phone,
        email
    };
}

async function buildOneCOrderFromBitrixDeal(
    deal,
    productExternalIdCache
) {
    const dealId =
        Number(
            deal?.ID ||
            deal?.id ||
            0
        );

    if (!dealId) {
        throw new Error(
            'Bitrix deal без ID'
        );
    }

    const orderId =
        String(
            deal?.ORIGIN_ID ||
            deal?.originId ||
            deal?.[
                BITRIX_ORDER_FIELDS.orderNumber
            ] ||
            dealId
        ).trim();

    const customer =
        await getBitrixContactForOneC(
            deal?.CONTACT_ID ||
            deal?.contactId
        );

    customer.address =
        String(
            deal?.[
                BITRIX_ORDER_FIELDS.deliveryAddress
            ] ||
            ''
        ).trim();

    customer.city =
        '';

    const rawRows =
        await bitrixCall(
            'crm.deal.productrows.get',
            {
                id:
                    dealId
            }
        );

    const rows =
        Array.isArray(rawRows)
            ? rawRows
            : [];

    if (!rows.length) {
        throw new Error(
            `Bitrix deal ${dealId}: нет товарных строк`
        );
    }

    const lines = [];
    let calculatedTotal = 0;
    let deliveryMethod = '';

    for (const row of rows) {
        const name =
            String(
                row?.PRODUCT_NAME ||
                row?.productName ||
                ''
            ).trim();

        const quantity =
            Math.max(
                1,
                Number(
                    row?.QUANTITY ||
                    row?.quantity ||
                    1
                )
            );

        const unitPrice =
            Math.max(
                0,
                Number(
                    row?.PRICE ||
                    row?.price ||
                    0
                )
            );

        const total =
            Number(
                (
                    quantity *
                    unitPrice
                ).toFixed(2)
            );

        if (
            /^ДОСТАВКА\s*[—-]/i.test(
                name
            )
        ) {
            deliveryMethod =
                name
                    .replace(
                        /^ДОСТАВКА\s*[—-]\s*/i,
                        ''
                    )
                    .trim();

            // Configure the actual 1C service GUID before testing delivery import.
            // Applied only to the explicitly selected test order; no silent fallback
            // to a random catalog item or modification of the paid amount.
            const mappedDeliveryId = String(
                process.env.ONEC_TEST_DELIVERY_ITEM_ID || ''
            ).trim();
            const mappedDeliveryCatalogId = String(
                process.env.ONEC_TEST_DELIVERY_CATALOG_ID || ''
            ).trim();
            const currentTestNumber = String(
                process.env.ONEC_PAYMENT_TEST_PUBLIC_NUMBER || ''
            ).trim();
            const useDeliveryMapping =
                Boolean(mappedDeliveryId && currentTestNumber) &&
                String(deal?.[BITRIX_ORDER_FIELDS.orderNumber] || '').trim() === currentTestNumber;

            lines.push({
                id: useDeliveryMapping ? mappedDeliveryId : 'ORDER_DELIVERY',
                catalogId: useDeliveryMapping ? mappedDeliveryCatalogId : '',
                name: name || 'Доставка заказа',
                quantity,
                unitPrice,
                total,
                type: 'Услуга'
            });
            if (useDeliveryMapping) {
                console.log('1C test delivery mapping enabled:', JSON.stringify({
                    publicNumber: currentTestNumber,
                    itemId: mappedDeliveryId,
                    catalogId: mappedDeliveryCatalogId,
                    amount: total
                }));
            }

            calculatedTotal +=
                total;

            continue;
        }

        const productId =
            Number(
                row?.PRODUCT_ID ||
                row?.productId ||
                0
            );

        let externalId =
            productId
                ? (
                    productExternalIdCache.get(
                        productId
                    ) ||
                    ''
                )
                : '';

        if (
            productId &&
            !externalId
        ) {
            const productResult =
                await bitrixCall(
                    'catalog.product.get',
                    {
                        id:
                            productId
                    }
                );

            const product =
                productResult?.product ||
                productResult?.item ||
                productResult ||
                {};

            externalId =
                String(
                    product?.xmlId ||
                    product?.XML_ID ||
                    ''
                )
                    .trim()
                    .replace(
                        /^RTN:/i,
                        ''
                    );

            if (externalId) {
                productExternalIdCache.set(
                    productId,
                    externalId
                );
            }
        }

        if (!externalId) {
            externalId =
                oneCExternalIdFromBitrixProductName(
                    name
                );

            if (externalId) {
                console.warn(
                    '1C product alias used:',
                    JSON.stringify({
                        dealId,
                        productId:
                            productId ||
                            null,
                        name,
                        externalId
                    })
                );
            }
        }

        if (!externalId) {
            throw new Error(
                `Bitrix deal ${dealId}: у позиции "${name}" нет PRODUCT_ID/XML_ID и не найден алиас 1С`
            );
        }

        const mapped =
            ONEC_PRODUCT_MAP[
                externalId
            ];

        if (!mapped) {
            throw new Error(
                `Bitrix deal ${dealId}: нет GUID 1С для ${externalId || name || productId}`
            );
        }

        lines.push({
            id:
                mapped.id,
            catalogId:
                ONEC_CATALOG_ID,
            name:
                mapped.name,
            quantity,
            unitPrice,
            total,
            type:
                'Товар'
        });

        calculatedTotal +=
            total;
    }

    const amount =
        Math.max(
            0,
            Number(
                deal?.OPPORTUNITY ||
                deal?.opportunity ||
                0
            )
        );

    if (
        Math.abs(
            calculatedTotal -
            amount
        ) > 0.05
    ) {
        throw new Error(
            `Bitrix deal ${dealId}: сумма строк ${calculatedTotal} != сумма сделки ${amount}`
        );
    }

    const created =
        oneCDateTimeParts(
            deal?.DATE_CREATE ||
            deal?.dateCreate ||
            new Date().toISOString()
        );

    const paid =
        oneCDateTimeParts(
            deal?.BEGINDATE ||
            deal?.begindate ||
            deal?.DATE_CREATE ||
            deal?.dateCreate ||
            new Date().toISOString()
        );

    return {
        orderId,
        publicNumber:
            String(
                deal?.[
                    BITRIX_ORDER_FIELDS.orderNumber
                ] ||
                getPublicOrderNumber(
                    orderId
                )
            ).trim(),
        date:
            created.date,
        time:
            created.time,
        paidDate:
            paid.date,
        paidTime:
            paid.time,
        amount,
        customer,
        customerId:
            oneCCustomerId(
                customer
            ),
        deliveryMethod,
        fulfillment: {
            store:
                RTN_FULFILLMENT_STORE,
            city:
                RTN_FULFILLMENT_CITY,
            address:
                RTN_FULFILLMENT_ADDRESS
        },
        promoCode:
            '',
        paymentId:
            `RTN-${orderId}`,
        lines
    };
}

async function buildOneCBitrixPaidOrdersCommerceMl(
    cmlVersion = '2.07'
) {
    const [
        deals,
        paymentResult,
        receiptResult
    ] = await Promise.all([
        listBitrixPaidRtnDeals(),
        fetchAllYooKassaPayments(),
        fetchAllYooKassaReceipts()
    ]);

    const yooKassaPaymentsByOrderId =
        new Map();

    for (const payment of paymentResult.payments) {
        const orderId =
            String(
                payment?.metadata?.orderId ||
                ''
            ).trim();

        const refunded =
            Number(
                payment?.refunded_amount?.value ||
                0
            );

        if (
            orderId &&
            payment?.status === 'succeeded' &&
            payment?.paid === true &&
            refunded <= 0
        ) {
            yooKassaPaymentsByOrderId.set(
                orderId,
                payment
            );
        }
    }

    const yooKassaReceiptsByPaymentId =
        new Map();

    for (const receipt of receiptResult.receipts) {
        if (
            receipt?.type === 'payment' &&
            receipt?.status === 'succeeded' &&
            receipt?.payment_id
        ) {
            yooKassaReceiptsByPaymentId.set(
                String(receipt.payment_id),
                receipt
            );
        }
    }

    const localOrders =
        readOrders();

    const productExternalIdCache =
        new Map();

    const orders = [];
    const skipped = [];
    const errors = [];
    const testPublicNumber =
        String(
            process.env.ONEC_PAYMENT_TEST_PUBLIC_NUMBER ||
            ''
        ).trim();

    const testLimit =
        Math.max(
            0,
            Number(
                process.env.ONEC_PAYMENT_TEST_LIMIT ||
                0
            )
        );

    const oneCImportMode =
        String(
            process.env.ONEC_PAYMENT_IMPORT_MODE ||
            'payment'
        )
            .trim()
            .toLowerCase();

    const exportOrderDocuments =
        oneCImportMode === 'order';

    for (const deal of deals) {
        const dealId =
            Number(
                deal?.ID ||
                deal?.id ||
                0
            );

        const orderId =
            String(
                deal?.ORIGIN_ID ||
                deal?.originId ||
                deal?.[
                    BITRIX_ORDER_FIELDS.orderNumber
                ] ||
                dealId
            ).trim();

        const existing =
            localOrders.find(order =>
                String(
                    order?.orderId ||
                    ''
                ).trim() ===
                    orderId
            );

        const rawPublicNumber =
            String(
                deal?.[
                    BITRIX_ORDER_FIELDS.orderNumber
                ] ||
                getPublicOrderNumber(
                    orderId
                )
            ).trim();

        if (
            testPublicNumber &&
            rawPublicNumber !==
                testPublicNumber
        ) {
            skipped.push({
                orderId,
                dealId,
                publicNumber:
                    rawPublicNumber,
                reason:
                    'payment_test_filter'
            });
            continue;
        }

        const bitrixExportedAt =
            String(
                deal?.[
                    BITRIX_ORDER_FIELDS.onecExportedAt
                ] || ''
            ).trim();

        const bitrixPaymentSyncedAt =
            String(
                deal?.[
                    BITRIX_ORDER_FIELDS.onecPaymentSyncedAt
                ] || ''
            ).trim();

        const bitrixPaymentDocumentSyncedAt =
            String(
                deal?.[
                    BITRIX_ORDER_FIELDS.onecPaymentDocumentSyncedAt
                ] || ''
            ).trim();

        const bitrixReceiptSyncedAt =
            String(
                deal?.[
                    BITRIX_ORDER_FIELDS.onecReceiptSyncedAt
                ] || ''
            ).trim();

        const alreadyExported =
            Boolean(
                bitrixExportedAt ||
                existing?.onecDocumentId ||
                existing?.onecExportedAt
            );

        if (
            exportOrderDocuments &&
            alreadyExported &&
            !testPublicNumber &&
            !testLimit
        ) {
            skipped.push({
                orderId,
                dealId,
                reason:
                    'order_already_exported_1c'
            });
            continue;
        }

        if (
            !exportOrderDocuments &&
            (
                bitrixPaymentDocumentSyncedAt ||
                existing?.onecPaymentDocumentSyncedAt
            ) &&
            !testPublicNumber &&
            !testLimit
        ) {
            skipped.push({
                orderId,
                dealId,
                reason:
                    'payment_document_already_synced_1c'
            });
            continue;
        }

        try {
            const order =
                await buildOneCOrderFromBitrixDeal(
                    deal,
                    productExternalIdCache
                );

            const yooKassaPayment =
                yooKassaPaymentsByOrderId.get(
                    orderId
                );

            if (!yooKassaPayment) {
                if (alreadyExported) {
                    skipped.push({
                        orderId,
                        dealId,
                        reason:
                            'legacy_order_without_yookassa_payment'
                    });
                    continue;
                }

                throw new Error(
                    `Не найден успешный платеж ЮKassa для заказа ${orderId}`
                );
            }

            const yooKassaPaymentId =
                String(
                    yooKassaPayment?.id ||
                    ''
                ).trim();

            const yooKassaReceipt =
                yooKassaReceiptsByPaymentId.get(
                    yooKassaPaymentId
                );

            if (!yooKassaReceipt) {
                if (alreadyExported) {
                    skipped.push({
                        orderId,
                        dealId,
                        paymentId:
                            yooKassaPaymentId,
                        reason:
                            'legacy_order_without_yookassa_receipt'
                    });
                    continue;
                }

                throw new Error(
                    `Не найден успешный фискальный чек ЮKassa для платежа ${yooKassaPaymentId}`
                );
            }

            const yooKassaAmount =
                Math.max(
                    0,
                    Number(
                        yooKassaPayment?.amount?.value ||
                        0
                    )
                );

            if (
                Math.abs(
                    Number(order.amount || 0) -
                    yooKassaAmount
                ) > 0.01
            ) {
                throw new Error(
                    `Сумма сделки Bitrix не совпадает с ЮKassa: ${order.amount} != ${yooKassaAmount}`
                );
            }

            const paid =
                oneCDateTimeParts(
                    yooKassaPayment?.captured_at ||
                    yooKassaPayment?.created_at
                );

            order.paymentId =
                yooKassaPaymentId;

            order.paidDate =
                paid.date;

            order.paidTime =
                paid.time;

            order.yooKassaReceipt = {
                id:
                    String(
                        yooKassaReceipt?.id ||
                        ''
                    ).trim(),
                status:
                    String(
                        yooKassaReceipt?.status ||
                        ''
                    ).trim(),
                type:
                    String(
                        yooKassaReceipt?.type ||
                        ''
                    ).trim(),
                registeredAt:
                    String(
                        yooKassaReceipt?.registered_at ||
                        ''
                    ).trim(),
                fiscalDocumentNumber:
                    String(
                        yooKassaReceipt?.fiscal_document_number ||
                        ''
                    ).trim(),
                fiscalStorageNumber:
                    String(
                        yooKassaReceipt?.fiscal_storage_number ||
                        ''
                    ).trim(),
                fiscalAttribute:
                    String(
                        yooKassaReceipt?.fiscal_attribute ||
                        ''
                    ).trim()
            };

            order.bitrixDealId = dealId;
            order.receiptBackfill =
                alreadyExported;

            console.log(
                '1C online payment candidate:',
                JSON.stringify({
                    orderId,
                    dealId,
                    publicNumber:
                        order.publicNumber,
                    siteDateTime:
                        oneCExchangeDateTime(
                            order.date,
                            order.time
                        ),
                    paymentId:
                        order.paymentId,
                    receiptId:
                        order.yooKassaReceipt?.id ||
                        null
                })
            );

            if (
                testPublicNumber &&
                rawPublicNumber ===
                    testPublicNumber
            ) {
                console.log(
                    '1C test order lines:',
                    JSON.stringify({
                        orderId,
                        publicNumber:
                            order.publicNumber,
                        amount:
                            order.amount,
                        deliveryMethod:
                            order.deliveryMethod ||
                            '',
                        lines:
                            order.lines.map(
                                line => ({
                                    id:
                                        line.id,
                                    catalogId:
                                        line.catalogId ||
                                        '',
                                    name:
                                        line.name,
                                    type:
                                        line.type,
                                    quantity:
                                        line.quantity,
                                    unitPrice:
                                        line.unitPrice,
                                    total:
                                        line.total
                                })
                            )
                    })
                );
            }

            orders.push(order);

            if (
                testLimit &&
                orders.length >= testLimit
            ) {
                break;
            }
        } catch (error) {
            errors.push({
                orderId,
                dealId,
                error:
                    error?.message ||
                    'Не удалось собрать заказ из Bitrix'
            });
        }

        await sleep(120);
    }

    if (errors.length) {
        const preview =
            errors
                .slice(0, 10)
                .map(item =>
                    `${item.orderId || item.dealId}: ${item.error}`
                )
                .join('; ');

        console.warn(
            `1C Bitrix bulk export: skipping ${errors.length} invalid order(s). ${preview}`
        );

        for (const item of errors) {
            skipped.push({
                orderId:
                    item.orderId ||
                    '',
                dealId:
                    Number(
                        item.dealId ||
                        0
                    ),
                reason:
                    'invalid_order',
                error:
                    item.error
            });
        }

        if (!orders.length) {
            throw new Error(
                `1С Bitrix bulk export: нет готовых заказов. ${preview}`
            );
        }
    }

    return {
        orders,
        skipped,
        candidates:
            deals.length,
        exports:
            orders.map(order => ({
                orderId:
                    order.orderId,
                dealId:
                    Number(
                        order.bitrixDealId ||
                        0
                    )
            })),
        xml:
            exportOrderDocuments
                ? oneCOrdersCommerceMl(
                    orders,
                    cmlVersion
                )
                : oneCPaymentsCommerceMl(
                    orders,
                    cmlVersion
                )
    };
}

async function buildOneCPaidOrdersCommerceMl(
    cmlVersion = '2.07'
) {
    const [
        paymentResult,
        receiptResult
    ] = await Promise.all([
        fetchAllYooKassaPayments(),
        fetchAllYooKassaReceipts()
    ]);

    const receiptsByPaymentId =
        new Map();

    for (
        const receipt
        of receiptResult.receipts
    ) {
        if (
            receipt?.type === 'payment' &&
            receipt?.status === 'succeeded' &&
            receipt?.payment_id
        ) {
            receiptsByPaymentId.set(
                String(receipt.payment_id),
                receipt
            );
        }
    }

    const localOrders =
        readOrders();

    const candidates =
        paymentResult.payments
            .filter(payment => {
                const amount =
                    Number(
                        payment?.amount?.value ||
                        0
                    );

                const refunded =
                    Number(
                        payment?.refunded_amount?.value ||
                        0
                    );

                return (
                    payment?.status === 'succeeded' &&
                    payment?.paid === true &&
                    amount > 0 &&
                    refunded <= 0
                );
            })
            .sort((left, right) =>
                String(
                    left?.created_at ||
                    ''
                ).localeCompare(
                    String(
                        right?.created_at ||
                        ''
                    )
                )
            );

    const orders = [];
    const skipped = [];
    const errors = [];

    for (const payment of candidates) {
        const metadata =
            payment?.metadata || {};

        const orderId =
            String(
                metadata.orderId ||
                payment?.id ||
                ''
            ).trim();

        const paymentId =
            String(
                payment?.id ||
                ''
            ).trim();

        const existing =
            localOrders.find(order =>
                (
                    orderId &&
                    String(
                        order?.orderId ||
                        ''
                    ).trim() ===
                        orderId
                ) ||
                (
                    paymentId &&
                    String(
                        order?.paymentId ||
                        ''
                    ).trim() ===
                        paymentId
                )
            );

        if (
            existing?.onecDocumentId ||
            existing?.onecExportedAt
        ) {
            skipped.push({
                orderId,
                paymentId,
                reason:
                    existing?.onecDocumentId
                        ? 'already_linked_1c'
                        : 'already_exported_1c'
            });
            continue;
        }

        const receipt =
            receiptsByPaymentId.get(
                paymentId
            );

        if (!receipt) {
            errors.push({
                orderId,
                paymentId,
                error:
                    'Не найден успешный фискальный чек'
            });
            continue;
        }

        try {
            const order =
                buildOneCOrderFromPaymentReceipt(
                    payment,
                    receipt
                );

            orders.push(order);
        } catch (error) {
            errors.push({
                orderId,
                paymentId,
                error:
                    error?.message ||
                    'Не удалось собрать заказ CommerceML'
            });
        }
    }

    if (errors.length) {
        const preview =
            errors
                .slice(0, 10)
                .map(item =>
                    `${item.orderId || item.paymentId}: ${item.error}`
                )
                .join('; ');

        throw new Error(
            `1С bulk export заблокирован: ${errors.length} заказ(ов) не готовы. ${preview}`
        );
    }

    return {
        orders,
        skipped,
        candidates:
            candidates.length,
        xml:
            oneCOrdersCommerceMl(
                orders,
                cmlVersion
            )
    };
}


app.all(
    '/api/1c/exchange',
    express.raw({
        type: () => true,
        limit: '12mb'
    }),
    async (req, res) => {
        const type =
            String(
                req.query?.type ||
                ''
            ).trim().toLowerCase();

        const mode =
            String(
                req.query?.mode ||
                ''
            ).trim().toLowerCase();

        const requestedCmlVersionRaw =
            String(
                req.query?.version ||
                req.query?.cmlVersion ||
                req.query?.cmlversion ||
                ''
            ).trim();

        const requestedCmlVersion =
            ['2.07', '2.08', '2.10'].includes(
                requestedCmlVersionRaw
            )
                ? requestedCmlVersionRaw
                : '';

        console.log(
            '1C exchange request:',
            JSON.stringify({
                method: req.method,
                type,
                mode,
                version:
                    requestedCmlVersionRaw ||
                    null,
                filename:
                    req.query?.filename ||
                    null
            })
        );

        // 1С УТ при кнопке "Проверить соединение" может сначала
        // обращаться с type=catalog, даже если нам нужен обмен заказами.
        // Авторизацию разрешаем проверить для sale/catalog, но
        // реальные catalog-операции ниже не обслуживаем.
        if (
            type !== 'sale' &&
            type !== 'catalog'
        ) {
            return oneCText(
                res,
                400,
                'failure\nНеподдерживаемый тип обмена'
            );
        }

        if (mode === 'checkauth') {
            if (!isOneCBasicAuthValid(req)) {
                res.set(
                    'WWW-Authenticate',
                    'Basic realm="RTN.PRO 1C Exchange"'
                );

                return oneCText(
                    res,
                    401,
                    'failure\nНеверный логин или пароль обмена'
                );
            }

            cleanupOneCSessions();

            const sessionId =
                crypto.randomBytes(24)
                    .toString('hex');

            const csrf =
                crypto.randomBytes(16)
                    .toString('hex');

            onecSessions.set(
                sessionId,
                {
                    createdAt:
                        Date.now(),
                    csrf
                }
            );

            return oneCText(
                res,
                200,
                [
                    'success',
                    ONEC_COOKIE_NAME,
                    sessionId,
                    `sessid=${csrf}`
                ].join('\n')
            );
        }

        const session =
            getOneCSessionFromRequest(req);

        if (!session) {
            return oneCText(
                res,
                401,
                'failure\nСессия обмена не найдена. Повторите checkauth.'
            );
        }

        if (requestedCmlVersion) {
            session.cmlVersion =
                requestedCmlVersion;
        }

        const effectiveCmlVersion =
            session.cmlVersion ||
            '2.07';

        if (type === 'catalog') {
            if (mode === 'init') {
                resetOneCCatalogCapture();

                return oneCText(
                    res,
                    200,
                    [
                        'zip=no',
                        'file_limit=10485760'
                    ].join('\n')
                );
            }

            if (mode === 'file') {
                try {
                    const saved =
                        saveOneCCatalogChunk(
                            req.query?.filename,
                            req.body
                        );

                    console.log(
                        `1C catalog capture: ${saved.name}, ${saved.bytes} bytes total`
                    );

                    return oneCText(
                        res,
                        200,
                        'success'
                    );

                } catch (error) {
                    console.error(
                        '1C catalog capture file error:',
                        error.message
                    );

                    return oneCText(
                        res,
                        500,
                        `failure\n${error.message}`
                    );
                }
            }

            if (mode === 'import') {
                try {
                    const result =
                        await processOneCCatalogImport(
                            req.query?.filename
                        );

                    console.log(
                        '1C catalog import: ' +
                        result.file +
                        ', blocks=' +
                        result.blocks +
                        ', qty=' +
                        result.withQuantity +
                        ', mapped=' +
                        result.mapped +
                        ', stored=' +
                        result.stored +
                        ', bitrixUpdated=' +
                        result.bitrixUpdated +
                        ', bitrixFailed=' +
                        result.bitrixFailed
                    );

                    return oneCText(
                        res,
                        200,
                        'success'
                    );
                } catch (error) {
                    console.error(
                        '1C catalog import error:',
                        error.response?.data ||
                        error.message
                    );

                    return oneCText(
                        res,
                        500,
                        'failure\n' +
                        error.message
                    );
                }
            }

            if (
                mode === 'complete' ||
                mode === 'deactivate'
            ) {
                return oneCText(
                    res,
                    200,
                    'success'
                );
            }

            return oneCText(
                res,
                400,
                `failure\nНеподдерживаемый catalog mode=${mode || 'empty'}`
            );
        }

        if (mode === 'init') {
            resetOneCSaleCapture();

            return oneCText(
                res,
                200,
                [
                    'zip=no',
                    'file_limit=10485760'
                ].join('\n')
            );
        }

        if (mode === 'query') {
            if (!ONEC_ORDER_EXPORT_ENABLED) {
                return res.status(200).type('application/xml; charset=utf-8').send(oneCEmptyCommerceMl(effectiveCmlVersion));
            }
            try {
                // Standard RTN.PRO paid-order exchange; legacy recovery modes are retired.
                const batch = await getRtnOrdersExchange().query(session, effectiveCmlVersion);
                console.log('1C order query:', JSON.stringify({ count: batch.orderIds.length, pending: Boolean(batch.id) }));
                session.rtnLastOrderCount = batch.orderIds.length;
                return res.status(200).set('Cache-Control', 'no-store').type('application/xml; charset=utf-8').send(batch.xml);
            } catch (error) {
                console.error('1C order query failed:', error.message);
                await notifyOneCExchange('🚨 RTN.PRO → 1С: ошибка получения заказов. Причина: ' + error.message, false);
                return oneCText(res, 500, 'failure\nНе удалось подготовить заказы. Проверьте отчет сверки и журнал обмена.');
            }
        }
        if (mode === 'success') {
            try {
                await getRtnOrdersExchange().success(session);
                await notifyOneCExchange('✅ RTN.PRO ↔ 1С: обмен заказами завершён. Передано с сайта: ' + Number(session.rtnLastOrderCount || 0) + '. Подтверждение 1С получено.', true);
                delete session.rtnLastOrderCount;
                return oneCText(res, 200, 'success');
            } catch (error) {
                console.error('1C order acknowledgement failed:', error.message);
                await notifyOneCExchange('🚨 RTN.PRO → 1С: подтверждение обмена не сохранено. Причина: ' + error.message, false);
                return oneCText(res, 500, 'failure\nПодтверждение заказов не сохранено; повторите обмен.');
            }
        }

        if (mode === 'file') {
            try {
                const saved =
                    saveOneCSaleChunk(
                        req.query?.filename,
                        req.body
                    );

                console.log(
                    `1C sale capture: ${saved.name}, ${saved.bytes} bytes total`
                );

                return oneCText(
                    res,
                    200,
                    'success'
                );

            } catch (error) {
                console.error(
                    '1C sale capture file error:',
                    error.message
                );

                return oneCText(
                    res,
                    500,
                    `failure\n${error.message}`
                );
            }
        }

        if (mode === 'import') {
            try {
                const result =
                    await processOneCSaleImport(
                        req.query?.filename
                    );

                console.log(
                    '1C sale import: ' +
                    result.file +
                    ', ' +
                    result.documents +
                    ' documents, ' +
                    result.linked +
                    ' local linked, ' +
                    result.bitrixLinked +
                    ' Bitrix linked, ' +
                    result.bitrixChanged +
                    ' Bitrix changed'
                );

                return oneCText(
                    res,
                    200,
                    'success'
                );

            } catch (error) {
                console.error(
                    '1C sale import error:',
                    error.message
                );

                return oneCText(
                    res,
                    500,
                    'failure\n' +
                    error.message
                );
            }
        }

        if (
            mode === 'complete' ||
            mode === 'deactivate'
        ) {
            return oneCText(
                res,
                200,
                'success'
            );
        }

        return oneCText(
            res,
            400,
            `failure\nНеподдерживаемый mode=${mode || 'empty'}`
        );
    }
);

app.get(
    '/api/admin/1c/catalog-capture',
    requireBlogAdmin,
    (req, res) => {
        try {
            if (
                !fs.existsSync(
                    ONEC_CATALOG_CAPTURE_DIR
                )
            ) {
                return res.json({
                    count: 0,
                    files: []
                });
            }

            const files =
                fs.readdirSync(
                    ONEC_CATALOG_CAPTURE_DIR,
                    {
                        withFileTypes: true
                    }
                )
                .filter(entry =>
                    entry.isFile()
                )
                .map(entry => {
                    const fullPath =
                        path.join(
                            ONEC_CATALOG_CAPTURE_DIR,
                            entry.name
                        );

                    const stat =
                        fs.statSync(fullPath);

                    return {
                        name:
                            entry.name,
                        bytes:
                            stat.size,
                        updatedAt:
                            stat.mtime.toISOString(),
                        xml:
                            /\.xml$/i.test(
                                entry.name
                            )
                    };
                })
                .sort(
                    (left, right) =>
                        left.name.localeCompare(
                            right.name,
                            'ru'
                        )
                );

            return res.json({
                count:
                    files.length,
                files
            });

        } catch (error) {
            return res.status(500).json({
                error:
                    error.message ||
                    'Не удалось прочитать захваченные файлы 1С'
            });
        }
    }
);

app.get(
    '/api/admin/1c/catalog-capture/:filename',
    requireBlogAdmin,
    (req, res) => {
        try {
            const safeName =
                sanitizeOneCCatalogFilename(
                    req.params.filename
                );

            if (
                !safeName ||
                safeName !==
                    String(
                        req.params.filename ||
                        ''
                    )
            ) {
                return res.status(400).json({
                    error:
                        'Некорректное имя файла'
                });
            }

            const fullPath =
                path.join(
                    ONEC_CATALOG_CAPTURE_DIR,
                    safeName
                );

            if (
                !fs.existsSync(fullPath) ||
                !fs.statSync(fullPath).isFile()
            ) {
                return res.status(404).json({
                    error:
                        'Файл не найден'
                });
            }

            res.set(
                'Cache-Control',
                'no-store'
            );

            if (/\.xml$/i.test(safeName)) {
                res.type(
                    'application/xml; charset=utf-8'
                );
            } else {
                res.type(
                    'application/octet-stream'
                );
            }

            return res.sendFile(fullPath);

        } catch (error) {
            return res.status(500).json({
                error:
                    error.message ||
                    'Не удалось отдать файл 1С'
            });
        }
    }
);


app.get(
    '/api/admin/1c/sale-capture',
    requireBlogAdmin,
    (req, res) => {
        try {
            if (
                !fs.existsSync(
                    ONEC_SALE_CAPTURE_DIR
                )
            ) {
                return res.json({
                    count: 0,
                    files: []
                });
            }

            const files =
                fs.readdirSync(
                    ONEC_SALE_CAPTURE_DIR,
                    {
                        withFileTypes: true
                    }
                )
                .filter(entry =>
                    entry.isFile()
                )
                .map(entry => {
                    const fullPath =
                        path.join(
                            ONEC_SALE_CAPTURE_DIR,
                            entry.name
                        );

                    const stat =
                        fs.statSync(fullPath);

                    return {
                        name: entry.name,
                        bytes: stat.size,
                        updatedAt:
                            stat.mtime.toISOString(),
                        xml:
                            /\.xml$/i.test(
                                entry.name
                            )
                    };
                })
                .sort(
                    (left, right) =>
                        left.name.localeCompare(
                            right.name,
                            'ru'
                        )
                );

            return res.json({
                count:
                    files.length,
                files
            });

        } catch (error) {
            return res.status(500).json({
                error:
                    error.message ||
                    'Не удалось прочитать входящие файлы заказов 1С'
            });
        }
    }
);

app.get(
    '/api/admin/1c/sale-capture/:filename',
    requireBlogAdmin,
    (req, res) => {
        try {
            const safeName =
                sanitizeOneCCatalogFilename(
                    req.params.filename
                );

            if (
                !safeName ||
                safeName !==
                    String(
                        req.params.filename ||
                        ''
                    )
            ) {
                return res.status(400).json({
                    error:
                        'Некорректное имя файла'
                });
            }

            const fullPath =
                path.join(
                    ONEC_SALE_CAPTURE_DIR,
                    safeName
                );

            if (
                !fs.existsSync(fullPath) ||
                !fs.statSync(fullPath).isFile()
            ) {
                return res.status(404).json({
                    error:
                        'Файл не найден'
                });
            }

            res.set(
                'Cache-Control',
                'no-store'
            );

            if (/\.xml$/i.test(safeName)) {
                res.type(
                    'application/xml; charset=utf-8'
                );
            } else {
                res.type(
                    'application/octet-stream'
                );
            }

            return res.sendFile(fullPath);

        } catch (error) {
            return res.status(500).json({
                error:
                    error.message ||
                    'Не удалось отдать входящий файл заказов 1С'
            });
        }
    }
);


app.post(
    '/api/admin/1c/sale-import',
    requireBlogAdmin,
    express.raw({
        type: () => true,
        limit: '12mb'
    }),
    (req, res) => {
        try {
            const requestedName =
                String(
                    req.query?.filename ||
                    'manual-orders.xml'
                ).trim();

            const safeName =
                sanitizeOneCCatalogFilename(
                    requestedName
                );

            if (!safeName) {
                return res.status(400).json({
                    error:
                        'Некорректное имя XML-файла'
                });
            }

            const body =
                Buffer.isBuffer(req.body)
                    ? req.body
                    : Buffer.from(
                        req.body == null
                            ? ''
                            : String(req.body),
                        'utf8'
                    );

            if (!body.length) {
                return res.status(400).json({
                    error:
                        'XML-файл пуст'
                });
            }

            fs.mkdirSync(
                ONEC_SALE_CAPTURE_DIR,
                {
                    recursive: true
                }
            );

            fs.writeFileSync(
                path.join(
                    ONEC_SALE_CAPTURE_DIR,
                    safeName
                ),
                body
            );

            const result =
                processOneCSaleImport(
                    safeName
                );

            return res.json({
                ok: true,
                ...result
            });

        } catch (error) {
            console.error(
                '1C manual sale import error:',
                error.message
            );

            return res.status(500).json({
                ok: false,
                error:
                    error.message ||
                    'Не удалось обработать XML 1С'
            });
        }
    }
);


// Read-only diagnostics for the two manually reviewed RTN orders. No state changes.
app.get('/api/admin/1c/blocked-orders-diagnostic', requireBlogAdmin, async (req, res) => {
    const ids = ['1791193530114-f5z3mx', '1792297958450-l30tlp'];
    try {
        const { createCollector } = require('./rtn-onec-source');
        const { fingerprint, documentXml } = require('./rtn-onec-orders');
        const collect = createCollector({
            bitrixCall,
            readLocalOrders() {
                if (!fs.existsSync(ORDER_DATA_FILE)) return [];
                const parsed = JSON.parse(fs.readFileSync(ORDER_DATA_FILE, 'utf8'));
                if (!Array.isArray(parsed)) throw new Error('invalid_local_order_store');
                return parsed;
            },
            config: {
                productMap: ONEC_PRODUCT_MAP,
                catalogId: ONEC_CATALOG_ID,
                deliveryId: String(process.env.ONEC_DELIVERY_ITEM_ID || '').trim(),
                deliveryCatalogId: String(process.env.ONEC_DELIVERY_CATALOG_ID || ONEC_CATALOG_ID).trim(),
                retailEnabled: ONEC_RETAIL_CUSTOMER_ENABLED,
                retailId: ONEC_RETAIL_CUSTOMER_ID,
                fulfillment: { store: RTN_FULFILLMENT_STORE, city: RTN_FULFILLMENT_CITY, address: RTN_FULFILLMENT_ADDRESS }
            }
        });
        const {orders,skipped} = await collect();
        const results = ids.map(orderId => {
            const order = orders.find(item => item.orderId === orderId);
            const reasons = skipped.filter(item => item.orderId === orderId).map(item => item.reason);
            if (!order) return {orderId, eligible:false, reasons};
            let xmlValid = true, xmlError = null;
            try {documentXml(order, {
                retailEnabled: ONEC_RETAIL_CUSTOMER_ENABLED,
                retailId: ONEC_RETAIL_CUSTOMER_ID
            });} catch (err) { xmlValid=false; xmlError=err.message; }
            return {orderId, eligible:xmlValid, fingerprint:fingerprint(order), publicNumber:order.publicNumber,
                totalKopecks:order.amount, productNames:order.lines.map(line => line.name), xmlError, reasons};
        });
        return res.set('Cache-Control', 'no-store').json({readOnly:true, results});
    } catch (err) {
        console.error('1C blocked order diagnostic failed:',err.message);
        return res.status(503).json({error:'Order diagnostic unavailable'});
    }
});

app.get('/api/admin/1c/orders-report', requireBlogAdmin, async (req, res) => {
    try {
        const store = require('./rtn-onec-store').mysqlStore(require('./db').getPool);
        return res.set('Cache-Control', 'no-store').json(await store.readReport());
    } catch (error) {
        console.error('1C order report unavailable:', error.message);
        return res.status(503).json({error:'Отчет обмена недоступен; проверьте инициализацию состояния.'});
    }
});

app.post(
    '/api/admin/1c/arm-test-order',
    requireBlogAdmin,
    (req, res) => {
        if (!ONEC_ORDER_EXPORT_ENABLED) {
            return res.status(409).json({
                ok: false,
                error:
                    'ONEC_ORDER_EXPORT_ENABLED выключен'
            });
        }

        const requestedOrderId =
            normalizeEnvValue(
                req.query?.orderId ||
                req.body?.orderId ||
                ''
            );

        if (requestedOrderId) {
            onecSaleTestOrderId =
                requestedOrderId;
        }

        if (!onecSaleTestOrderId) {
            return res.status(409).json({
                ok: false,
                error:
                    'orderId для тестовой выгрузки не задан'
            });
        }

        onecSaleDeliveredOrders.delete(
            onecSaleTestOrderId
        );
        onecSaleExportArmed = true;

        return res.json({
            ok: true,
            armed: true,
            orderId:
                onecSaleTestOrderId
        });
    }
);


app.post(
    '/api/admin/1c/disarm-test-order',
    requireBlogAdmin,
    (req, res) => {
        onecSaleExportArmed = false;

        return res.json({
            ok: true,
            armed: false
        });
    }
);


app.get(
    '/api/admin/1c/status',
    requireBlogAdmin,
    (req, res) => {
        res.json({
            configured:
                Boolean(
                    ONEC_EXCHANGE_LOGIN &&
                    ONEC_EXCHANGE_PASSWORD
                ),

            orderExportEnabled:
                ONEC_ORDER_EXPORT_ENABLED,

            orderExportOrderId:
                onecSaleTestOrderId ||
                null,

            exportArmed:
                onecSaleExportArmed,

            exportMode:
                'all_orders_reconciled_no_payments',

            deliveredThisProcess:
                Array.from(
                    onecSaleDeliveredOrders
                ),

            mappedProducts:
                Object.keys(
                    ONEC_PRODUCT_MAP
                ).length,

            exchangeUrl:
                `${PUBLIC_API_URL}/api/1c/exchange`,

            supportedTypes: [
                'sale',
                'catalog'
            ],

            catalogCapture:
                true,

            catalogCaptureDirectory:
                ONEC_CATALOG_CAPTURE_DIR,

            modes: [
                'checkauth',
                'init',
                'query',
                'file',
                'import',
                'complete',
                'success'
            ]
        });
    }
);


// ============================================================
// YANDEX COMMERCE PROTOCOL (YCP) — БАЗОВЫЕ МЕТОДЫ
// ============================================================

const ycpSessions = new Map();
const ycpOrders = new Map();

const YCP_SESSION_TTL_MS =
    60 * 60 * 1000;

function secureStringEqual(left, right) {
    const a = Buffer.from(String(left || ''));
    const b = Buffer.from(String(right || ''));

    if (a.length !== b.length) {
        return false;
    }

    return crypto.timingSafeEqual(a, b);
}

function extractYcpIncomingToken(req) {
    const authorization =
        String(
            req.get('authorization') ||
            ''
        ).trim();

    const strippedAuthorization =
        authorization.replace(
            /^(Bearer|Token|Api-Key)\s+/i,
            ''
        ).trim();

    return (
        strippedAuthorization ||
        String(req.get('x-api-key') || '').trim() ||
        String(req.get('api-key') || '').trim() ||
        String(req.get('x-ycp-token') || '').trim() ||
        String(req.get('x-access-token') || '').trim()
    );
}

function requireYcpAuth(req, res, next) {
    if (!YCP_ACCESS_TOKEN) {
        return res.status(503).json({
            error:
                'YCP access token is not configured'
        });
    }

    const incomingToken =
        extractYcpIncomingToken(req);

    if (
        !incomingToken ||
        !secureStringEqual(
            incomingToken,
            YCP_ACCESS_TOKEN
        )
    ) {
        return res.status(401).json({
            error:
                'Не авторизован'
        });
    }

    return next();
}

function cleanupYcpSessions() {
    const now = Date.now();

    for (
        const [sessionId, session]
        of ycpSessions.entries()
    ) {
        if (
            now - session.createdAt >
            YCP_SESSION_TTL_MS
        ) {
            ycpSessions.delete(sessionId);
        }
    }
}

function ycpStockForProduct() {
    return YCP_DEFAULT_STOCK;
}

function ycpProductVariations(product) {
    if (!product) {
        return [];
    }

    return YCP_PRODUCTS
        .filter(candidate =>
            candidate.group === product.group &&
            candidate.id !== product.id
        )
        .map(candidate =>
            buildYcpBasketItem(
                candidate,
                false
            )
        );
}

function ycpProductCharacteristics(product) {
    if (!product?.flavor) {
        return [];
    }

    return [
        {
            display_type:
                'text',

            code:
                'FLAVOR',

            name:
                'Вкус',

            properties: {
                value:
                    product.flavor
            }
        }
    ];
}

function buildYcpBasketItem(
    product,
    includeVariations = true
) {
    const item = {
        id:
            product.id,

        name:
            product.name,

        regular_price:
            product.price,

        final_price:
            product.price,

        img:
            product.img,

        url:
            product.url,

        warehouses: [
            {
                id:
                    YCP_WAREHOUSE_ID,

                available_quantity:
                    ycpStockForProduct(
                        product
                    )
            }
        ],

        dimensions:
            product.dimensions,

        characteristics:
            ycpProductCharacteristics(
                product
            )
    };

    if (includeVariations) {
        item.variations =
            ycpProductVariations(
                product
            );
    }

    return item;
}

function ycpActualInventory(items) {
    return {
        items:
            (Array.isArray(items)
                ? items
                : []
            )
                .map(requested => {
                    const product =
                        YCP_PRODUCTS_BY_ID[
                            String(
                                requested?.id ||
                                ''
                            )
                        ];

                    if (!product) {
                        return null;
                    }

                    return {
                        id:
                            product.id,

                        regular_price:
                            product.price,

                        final_price:
                            product.price,

                        warehouses: [
                            {
                                id:
                                    YCP_WAREHOUSE_ID,

                                available_quantity:
                                    ycpStockForProduct(
                                        product
                                    )
                            }
                        ]
                    };
                })
                .filter(Boolean)
    };
}

function validateYcpCheckoutItems(items) {
    if (
        !Array.isArray(items) ||
        !items.length
    ) {
        return {
            ok: false,
            status: 400,
            error: 'Корзина пуста'
        };
    }

    for (const requested of items) {
        const id =
            String(
                requested?.id ||
                ''
            );

        const product =
            YCP_PRODUCTS_BY_ID[id];

        if (!product) {
            return {
                ok: false,
                status: 404,
                error:
                    `Товар ${id} не найден`
            };
        }

        const quantity =
            Number(
                requested?.quantity
            );

        if (
            !Number.isInteger(quantity) ||
            quantity < 1
        ) {
            return {
                ok: false,
                status: 400,
                error:
                    `Некорректное количество для ${id}`
            };
        }

        const regularPrice =
            Number(
                requested?.regular_price
            );

        const finalPrice =
            Number(
                requested?.final_price
            );

        const stock =
            ycpStockForProduct(
                product
            );

        if (
            regularPrice !== product.price ||
            finalPrice !== product.price ||
            quantity > stock
        ) {
            return {
                ok: false,
                status: 409,
                error:
                    'Цены изменились или товары закончились',

                actual_inventory:
                    ycpActualInventory(
                        items
                    )
            };
        }
    }

    return {
        ok: true
    };
}

function ycpMerchantOrderNumber(
    sessionId
) {
    const suffix =
        String(sessionId || '')
            .replace(
                /[^a-zA-Z0-9]/g,
                ''
            )
            .slice(-8)
            .toUpperCase();

    return (
        `RTN-YCP-${suffix || Date.now()}`
    );
}

// 1. Получить список складов и магазинов
app.get(
    '/api/v1/warehouses',
    requireYcpAuth,
    (req, res) => {
        const offset =
            Math.max(
                0,
                Number(req.query.offset || 0) || 0
            );

        const limit =
            Math.max(
                1,
                Math.min(
                    100,
                    Number(req.query.limit || 100) || 100
                )
            );

        const warehouses = [
            {
                id:
                    YCP_WAREHOUSE_ID,

                title:
                    YCP_WAREHOUSE_TITLE,

                address:
                    YCP_WAREHOUSE_ADDRESS,

                description:
                    'Основная точка отгрузки RTN.PRO',

                // Самовывоз на сайте RTN есть,
                // но для YCP не включаем его до внесения
                // реального графика работы.
                self_pickup_options: {
                    enabled:
                        false
                },

                ycp_delivery_options: {
                    enabled:
                        true
                }
            }
        ];

        return res.json({
            warehouses:
                warehouses.slice(
                    offset,
                    offset + limit
                ),

            total_count:
                warehouses.length
        });
    }
);

// 2. Проверить текущую корзину
app.post(
    '/api/v1/checkout/basket/check',
    requireYcpAuth,
    (req, res) => {
        const items =
            Array.isArray(req.body?.items)
                ? req.body.items
                : [];

        if (!items.length) {
            return res.status(400).json({
                error:
                    'Корзина пуста'
            });
        }

        const result = [];

        for (const requested of items) {
            const id =
                String(
                    requested?.id ||
                    ''
                );

            const product =
                YCP_PRODUCTS_BY_ID[id];

            if (!product) {
                return res.status(404).json({
                    error:
                        `Товар ${id} не найден`
                });
            }

            result.push(
                buildYcpBasketItem(
                    product,
                    true
                )
            );
        }

        return res.json({
            items:
                result
        });
    }
);

// 3. Создать новую сессию чекаута
app.post(
    '/api/v1/checkout',
    requireYcpAuth,
    (req, res) => {
        cleanupYcpSessions();

        const sessionId =
            String(
                req.body?.session_id ||
                ''
            ).trim();

        if (!sessionId) {
            return res.status(400).json({
                error:
                    'Не указан session_id'
            });
        }

        const existing =
            ycpSessions.get(
                sessionId
            );

        if (existing) {
            if (existing.canceled) {
                return res.status(409).json({
                    error:
                        'Сессия уже отменена',

                    checkout_canceled:
                        true,

                    actual_inventory:
                        ycpActualInventory(
                            req.body?.items
                        )
                });
            }

            return res.status(200).json({
                order_number:
                    existing.orderNumber
            });
        }

        if (
            String(
                req.body?.warehouse_id ||
                ''
            ) !== YCP_WAREHOUSE_ID
        ) {
            return res.status(400).json({
                error:
                    'Неизвестный склад'
            });
        }

        const validation =
            validateYcpCheckoutItems(
                req.body?.items
            );

        if (!validation.ok) {
            return res
                .status(validation.status)
                .json({
                    error:
                        validation.error,

                    ...(
                        validation.actual_inventory
                            ? {
                                actual_inventory:
                                    validation.actual_inventory
                            }
                            : {}
                    )
                });
        }

        const orderNumber =
            ycpMerchantOrderNumber(
                sessionId
            );

        ycpSessions.set(
            sessionId,
            {
                sessionId,
                orderNumber,
                warehouseId:
                    YCP_WAREHOUSE_ID,
                items:
                    req.body.items,
                customer:
                    req.body?.customer || {},
                delivery:
                    req.body?.delivery || {},
                canceled:
                    false,
                placed:
                    false,
                createdAt:
                    Date.now()
            }
        );

        console.log(
            `YCP checkout created: session=${sessionId}, order=${orderNumber}`
        );

        return res.status(201).json({
            order_number:
                orderNumber
        });
    }
);

// 4. Оформить заказ
app.post(
    '/api/v1/checkout/placed',
    requireYcpAuth,
    async (req, res) => {
        cleanupYcpSessions();

        const sessionId =
            String(
                req.body?.session_id ||
                req.query?.session_id ||
                ''
            ).trim();

        const orderId =
            String(
                req.body?.order_id ||
                req.query?.order_id ||
                ''
            ).trim();

        const paymentMethod =
            String(
                req.body?.payment_method ||
                req.query?.payment_method ||
                ''
            ).trim();

        const onlinePaymentMethod =
            String(
                req.body?.online_payment_method ||
                ''
            ).trim();

        const orderNumber =
            String(
                req.body?.order_number ||
                ''
            ).trim();

        if (
            !sessionId ||
            !orderId ||
            !['online', 'on_delivery']
                .includes(paymentMethod)
        ) {
            return res.status(400).json({
                error:
                    'Некорректные данные заказа'
            });
        }

        const session =
            ycpSessions.get(
                sessionId
            );

        if (!session) {
            return res.status(404).json({
                error:
                    'Сессия не найдена'
            });
        }

        if (session.canceled) {
            return res.status(409).json({
                error:
                    'Сессия уже отменена'
            });
        }

        const existingOrder =
            ycpOrders.get(
                orderId
            );

        if (
            existingOrder?.canceled
        ) {
            return res.status(409).json({
                error:
                    'Заказ уже отменен'
            });
        }

        session.placed =
            true;

        session.orderId =
            orderId;

        session.paymentMethod =
            paymentMethod;

        ycpOrders.set(
            orderId,
            {
                orderId,
                sessionId,
                orderNumber:
                    orderNumber ||
                    session.orderNumber,
                paymentMethod,
                onlinePaymentMethod,
                customer:
                    session.customer,
                delivery:
                    session.delivery,
                items:
                    session.items,
                canceled:
                    false,
                createdAt:
                    Date.now()
            }
        );

        try {
            const customer =
                session.customer || {};

            const delivery =
                session.delivery || {};

            const paymentText =
                paymentMethod === 'online'
                    ? `ОПЛАЧЕН ОНЛАЙН${onlinePaymentMethod ? ` (${onlinePaymentMethod})` : ''}`
                    : 'ОПЛАТА ПРИ ПОЛУЧЕНИИ';

            const total =
                session.items.reduce(
                    (sum, item) =>
                        sum +
                        (
                            Number(item.final_price) *
                            Number(item.quantity)
                        ),
                    0
                ) +
                Number(
                    delivery?.price ||
                    0
                );

            await sendTelegramText(
                [
                    '🟡 RTN.PRO — ЗАКАЗ ЧЕРЕЗ YCP',
                    '',
                    `Заказ: ${compactTelegramValue(orderNumber || session.orderNumber)}`,
                    `YCP order: ${compactTelegramValue(orderId)}`,
                    `Статус: ${paymentText}`,
                    `Сумма: ${formatTelegramMoney(total)}`,
                    `Имя: ${compactTelegramValue(customer?.full_name)}`,
                    `Телефон: ${compactTelegramValue(customer?.phone)}`,
                    `Email: ${compactTelegramValue(customer?.email)}`,
                    `Доставка: ${compactTelegramValue(delivery?.service_display_name || delivery?.delivery_method)}`,
                    `Адрес: ${compactTelegramValue(delivery?.address?.address || delivery?.address?.locality)}`,
                    '',
                    'Товары:',
                    session.items
                        .map(
                            (item, index) => {
                                const product =
                                    YCP_PRODUCTS_BY_ID[
                                        String(
                                            item.id
                                        )
                                    ];

                                return `${index + 1}. ${compactTelegramValue(product?.name || item.id)} × ${Number(item.quantity) || 1}`;
                            }
                        )
                        .join('\n')
                ].join('\n')
            );
        } catch (error) {
            console.error(
                'YCP order Telegram error:',
                error.response?.data ||
                error.message
            );
        }

        console.log(
            `YCP checkout placed: session=${sessionId}, order=${orderId}, payment=${paymentMethod}`
        );

        return res.status(200).end();
    }
);

// 5. Отменить сессию
app.post(
    '/api/v1/checkout/cancel',
    requireYcpAuth,
    (req, res) => {
        cleanupYcpSessions();

        const sessionId =
            String(
                req.query?.session_id ||
                req.body?.session_id ||
                ''
            ).trim();

        if (!sessionId) {
            return res.status(400).json({
                error:
                    'Не указан session_id'
            });
        }

        const session =
            ycpSessions.get(
                sessionId
            );

        if (!session) {
            return res.status(404).json({
                error:
                    'Сессия не найдена'
            });
        }

        session.canceled =
            true;

        console.log(
            `YCP checkout canceled: session=${sessionId}`
        );

        return res.status(200).end();
    }
);

// 6. Отменить заказ
app.post(
    '/api/v1/order/cancel',
    requireYcpAuth,
    (req, res) => {
        const orderId =
            String(
                req.query?.order_id ||
                req.body?.order_id ||
                ''
            ).trim();

        if (!orderId) {
            return res.status(400).json({
                error:
                    'Не указан order_id'
            });
        }

        const order =
            ycpOrders.get(
                orderId
            );

        if (!order) {
            return res.status(404).json({
                error:
                    'Заказ не найден'
            });
        }

        order.canceled =
            true;

        console.log(
            `YCP order canceled: order=${orderId}`
        );

        return res.status(200).end();
    }
);


// ============================================================
// 404
// ============================================================

app.use((req, res) => {
    res.status(404).json({
        error: 'Endpoint not found'
    });
});

// ============================================================
// START
// ============================================================

const PORT =
    process.env.PORT ||
    3000;

app.listen(PORT, () => {
    console.log(
        `RTN API запущен на порту ${PORT}`
    );
    // Read-only SafeRoute health monitor; sends state-change alerts to the SAME
    // Telegram chat used by 1C and RTN order notifications.
    startSafeRouteMonitor({
        apiProvider: getSafeRouteApi,
        token: SAFEROUTE_TOKEN,
        shopId: SAFEROUTE_SHOP_ID,
        botReady: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID),
        notify: sendTelegramText
    });

    // Initialize the shared promo table early, before the first customer checkout.
    getPromo('ZAVARKA10')
        .then(promo => console.log('RTN promo registry ready:', promo?.active === true && promo.discountPercent === 10 ? 'ZAVARKA10 10%' : 'unexpected state'))
        .catch(error => console.error('RTN promo registry init error:', error.message));


    if (
        ['dry-run', 'execute'].includes(
            SAFEROUTE_BACKFILL_MODE
        )
    ) {
        setTimeout(async () => {
            try {
                await runPaidSafeRouteBackfill();
            } catch (error) {
                console.error(
                    'SafeRoute paid backfill startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 8000);
    }

    if (CDEK_PICKUP_MODE === 'execute') {
        setTimeout(async () => {
            try {
                await runCdekPickupRepairAndIntake();
            } catch (error) {
                console.error(
                    'CDEK pickup batch startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 12000);
    }

    if (
        ['dry-run', 'execute'].includes(
            CDEK_BACKFILL_MODE
        )
    ) {
        setTimeout(async () => {
            try {
                await runPaidCdekBackfill();
            } catch (error) {
                console.error(
                    'CDEK paid backfill startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 12000);
    }

    if (
        BITRIX_DELIVERY_FIX_MODE ===
        'execute'
    ) {
        setTimeout(async () => {
            try {
                await runBitrixDeliveryFix();
            } catch (error) {
                console.error(
                    'Bitrix delivery fix startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 18000);
    }

    if (BITRIX_CONTACT_REPAIR_MODE === 'execute') {
        setTimeout(async () => {
            try {
                await runBitrixContactRepair();
            } catch (error) {
                console.error(
                    'Bitrix contact repair startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 16000);
    }

    if (BITRIX_CDEK_DOCS_MODE === 'execute') {
        setTimeout(async () => {
            try {
                await runBitrixCdekDocsBackfill();
            } catch (error) {
                console.error(
                    'Bitrix CDEK docs backfill startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 20000);
    }

    if (BITRIX_DELIVERY_CLEANUP_MODE === 'execute') {
        setTimeout(async () => {
            try {
                await runBitrixDeliveryCleanup();
            } catch (error) {
                console.error(
                    'Bitrix delivery cleanup startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 14000);
    }

    if (
        ['dry-run', 'execute'].includes(
            BITRIX_PAID_BACKFILL_MODE
        )
    ) {
        setTimeout(async () => {
            try {
                await runBitrixPaidBackfill();
            } catch (error) {
                console.error(
                    'Bitrix paid backfill startup error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 18000);
    }

    if (isBitrixConfigured()) {
        setTimeout(async () => {
            try {
                // Сначала критичные для заказов поля промокодов.
                await syncPromoFieldsToBitrix();
            } catch (error) {
                console.error(
                    'Bitrix24 startup promo fields sync error:',
                    error.response?.data ||
                    error.message
                );
            }

            await sleep(1500);

            try {
                await syncOrderFieldsToBitrix();
            } catch (error) {
                console.error(
                    'Bitrix24 startup order fields sync error:',
                    error.response?.data ||
                    error.message
                );
            }

            await sleep(2000);

            try {
                // Каталог синхронизируем уже после CRM-полей, чтобы не забивать REST параллельными запросами.
                await syncAllRtnProductsToBitrix();
            } catch (error) {
                console.error(
                    'Bitrix24 startup catalog sync error:',
                    error.response?.data ||
                    error.message
                );
            }
        }, 1500);
    }
});

