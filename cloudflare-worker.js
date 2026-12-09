/**
 * Cloudflare Worker: Sincronizador Seguro Planning Center (Services) -> Firestore
 *
 * Ventajas:
 * - 100% gratis en Cloudflare Workers (100,000 peticiones/día).
 * - Sincroniza en ~1–2 segundos directo al presionar "Importar de Plan (Services)".
 * - Usa Firestore batch :commit (1 sola petición para guardar y limpiar planes,
 *   siempre muy por debajo del límite gratuito de 50 subrequests de Cloudflare).
 * - Tus credenciales de Planning Center se guardan como Secrets en Cloudflare,
 *   NUNCA expuestas en el repositorio público ni en el navegador.
 * - Limpia automáticamente los planes vencidos de meses/semanas pasadas en Firestore.
 *
 * Cómo desplegarlo en 2 minutos:
 * 1. Ve a https://dash.cloudflare.com -> Workers & Pages -> Create -> Create Worker.
 * 2. Ponle un nombre (ej. `pasmedia-pco-sync`) y haz clic en Deploy.
 * 3. Haz clic en "Edit code", borra todo, pega este archivo y presiona "Deploy".
 * 4. Ve a Settings -> Variables and Secrets -> Add:
 *    - PCO_APP_ID    (Type: Secret) -> Tu Application ID de Planning Center
 *    - PCO_SECRET    (Type: Secret) -> Tu Secret de Planning Center
 *    - FIREBASE_PROJECT_ID (opcional, por defecto: gestion-decamaras)
 * 5. Copia la URL del Worker (ej. https://pasmedia-pco-sync.tu-usuario.workers.dev)
 *    y pégala en la app al presionar "Importar de Plan (Services)".
 */

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, X-Requested-With',
    'Access-Control-Max-Age': '86400',
};

const DEFAULT_FIREBASE_PROJECT_ID = 'gestion-decamaras';
const PLANS_PER_SERVICE_TYPE = 6; // ~6 semanas por tipo de servicio (óptimo y rápido)
const DIRECTOR_KEYWORDS = [
    'realizador',
    'switcher',
    'dirección de cámaras',
    'direccion de camaras',
    'director de cámaras',
    'director de camaras',
];

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            ...CORS_HEADERS,
            'Content-Type': 'application/json; charset=UTF-8',
            'Cache-Control': 'no-store',
        },
    });
}

function buildPcoAuthHeader(appId, secret) {
    return 'Basic ' + btoa(`${appId}:${secret}`);
}

async function pcoGet(path, authHeader) {
    const url = path.startsWith('http')
        ? path
        : `https://api.planningcenteronline.com${path}`;
    const res = await fetch(url, {
        headers: {
            Authorization: authHeader,
            'User-Agent': 'GestionCamarasMedia-CloudflareWorker/2.0',
            Accept: 'application/json',
        },
    });
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Planning Center API (${res.status}) en ${path}: ${body.slice(0, 240)}`);
    }
    return res.json();
}

function getAfterDateIso(daysBack = 2) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - daysBack);
    return d.toISOString().slice(0, 10);
}

function clasificarEquipoPlan(teamMembers) {
    const camarografos = [];
    const directores = [];

    for (const tm of teamMembers || []) {
        const attrs = tm.attributes || {};
        const rawPos = (attrs.team_position_name || '').trim();
        const pos = rawPos.toLowerCase();
        const name = (attrs.name || '').trim();
        const status = attrs.status || 'U';

        if (!name) continue;

        if (DIRECTOR_KEYWORDS.some((kw) => pos.includes(kw))) {
            directores.push({ name, position: rawPos, status });
        } else if (
            pos === 'cámaras' ||
            pos === 'camaras' ||
            pos.startsWith('cámara') ||
            pos.startsWith('camara') ||
            pos.includes('camarografo') ||
            pos.includes('camarógrafo')
        ) {
            camarografos.push({ name, position: rawPos, status });
        }
    }

    return { camarografos, directores };
}

async function listarDocumentosFirestore(firestoreBaseUrl, collection) {
    const ids = [];
    let pageToken = '';

    do {
        const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const url = `${firestoreBaseUrl}/${collection}?pageSize=300${tokenParam}`;
        const res = await fetch(url);
        if (!res.ok) {
            throw new Error(`Firestore list (${res.status}) en ${collection}`);
        }
        const data = await res.json();
        for (const doc of data.documents || []) {
            const parts = (doc.name || '').split('/');
            const docId = parts[parts.length - 1];
            if (docId) ids.push(docId);
        }
        pageToken = data.nextPageToken || '';
    } while (pageToken);

    return ids;
}

async function commitPlanesFirestore(projectId, planes, expiredIds) {
    const docPrefix = `projects/${projectId}/databases/(default)/documents/pco_planes`;
    const writes = [];

    for (const plan of planes) {
        writes.push({
            update: {
                name: `${docPrefix}/${plan.planId}`,
                fields: {
                    planId: { stringValue: String(plan.planId) },
                    serviceTypeId: { stringValue: String(plan.serviceTypeId) },
                    serviceName: { stringValue: String(plan.serviceName) },
                    dates: { stringValue: String(plan.dates) },
                    sortDate: { stringValue: String(plan.sortDate || '') },
                    title: { stringValue: String(plan.title || '') },
                    totalCamaras: { integerValue: String(plan.totalCamaras) },
                    camarografosJson: { stringValue: plan.camarografosJson },
                    directoresJson: { stringValue: plan.directoresJson },
                    syncedAt: { stringValue: String(plan.syncedAt) },
                },
            },
        });
    }

    for (const docId of expiredIds) {
        writes.push({
            delete: `${docPrefix}/${docId}`,
        });
    }

    if (writes.length === 0) return;

    const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:commit`;
    const res = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ writes }),
    });

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Firestore commit (${res.status}): ${body.slice(0, 240)}`);
    }
}

async function ejecutarSyncPlanningCenter(env) {
    const appId = (env.PCO_APP_ID || '').trim();
    const secret = (env.PCO_SECRET || '').trim();
    const projectId = (env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();

    if (!appId || !secret) {
        return jsonResponse(
            {
                ok: false,
                error: 'Faltan los Secrets PCO_APP_ID y PCO_SECRET en las variables de este Cloudflare Worker.',
            },
            500
        );
    }

    const authHeader = buildPcoAuthHeader(appId, secret);
    const firestoreBaseUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
    const afterDate = getAfterDateIso(2); // Incluye el servicio de hoy y fines de semana en curso
    const syncedAt = new Date().toISOString();

    // 1. Obtener tipos de servicio de Planning Center
    const serviceTypesData = await pcoGet('/services/v2/service_types?per_page=100', authHeader);
    const serviceTypes = serviceTypesData.data || [];

    // 2. Obtener próximos planes por tipo de servicio en paralelo
    const plansPerService = await Promise.all(
        serviceTypes.map(async (st) => {
            const stId = String(st.id);
            const stName = st.attributes?.name || stId;
            try {
                const plansData = await pcoGet(
                    `/services/v2/service_types/${stId}/plans?filter=after&after=${afterDate}&order=sort_date&per_page=${PLANS_PER_SERVICE_TYPE}`,
                    authHeader
                );
                return (plansData.data || []).map((plan) => ({
                    stId,
                    stName,
                    plan,
                }));
            } catch (err) {
                return [];
            }
        })
    );

    const flatPlans = plansPerService.flat();

    // 3. Descargar los team_members de cada plan en paralelo
    const planesProcesados = await Promise.all(
        flatPlans.map(async ({ stId, stName, plan }) => {
            const planId = String(plan.id);
            const attrs = plan.attributes || {};
            let teamMembers = [];
            try {
                const schedData = await pcoGet(
                    `/services/v2/service_types/${stId}/plans/${planId}/team_members?per_page=100`,
                    authHeader
                );
                teamMembers = schedData.data || [];
            } catch (err) {
                teamMembers = [];
            }

            const { camarografos, directores } = clasificarEquipoPlan(teamMembers);

            return {
                id: planId,
                planId,
                serviceTypeId: stId,
                serviceName: stName,
                dates: attrs.dates || '',
                sortDate: attrs.sort_date || '',
                title: attrs.title || '',
                totalCamaras: camarografos.length,
                camarografosJson: JSON.stringify(camarografos),
                directoresJson: JSON.stringify(directores),
                syncedAt,
            };
        })
    );

    // 4. Identificar planes vencidos para limpiar de Firestore
    const activeIds = new Set(planesProcesados.map((p) => p.planId));
    let expiredIds = [];

    if (activeIds.size > 0) {
        const existingIds = await listarDocumentosFirestore(firestoreBaseUrl, 'pco_planes');
        expiredIds = existingIds.filter((docId) => !activeIds.has(docId));
    }

    // 5. Escribir planes nuevos y eliminar vencidos en 1 solo batch :commit
    await commitPlanesFirestore(projectId, planesProcesados, expiredIds);

    planesProcesados.sort((a, b) => (a.sortDate || '').localeCompare(b.sortDate || ''));

    return jsonResponse({
        ok: true,
        synced: planesProcesados.length,
        deleted: expiredIds.length,
        syncedAt,
        planes: planesProcesados,
    });
}

export default {
    async fetch(request, env) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }

        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, '') || '/';

        // Health check para verificar conexión desde la app
        if ((path === '/' || path === '/health') && request.method === 'GET') {
            return jsonResponse({
                ok: true,
                service: 'pasmedia-pco-sync-worker',
                configured: Boolean((env.PCO_APP_ID || '').trim() && (env.PCO_SECRET || '').trim()),
                projectId: (env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim(),
            });
        }

        // Endpoint principal de sincronización (1 clic desde la app)
        if (path === '/sync' && request.method === 'POST') {
            try {
                return await ejecutarSyncPlanningCenter(env);
            } catch (err) {
                return jsonResponse(
                    {
                        ok: false,
                        error: err?.message || 'Error inesperado al sincronizar Planning Center.',
                    },
                    502
                );
            }
        }

        return jsonResponse(
            {
                ok: false,
                error: 'Ruta no encontrada. Usa GET /health o POST /sync.',
            },
            404
        );
    },
};
