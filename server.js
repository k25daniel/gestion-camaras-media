const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;

// Cargar variables de entorno desde .env si existe
function loadEnvFile() {
    const envPath = path.join(ROOT_DIR, '.env');
    if (!fs.existsSync(envPath)) return;
    try {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const raw of lines) {
            const line = raw.trim();
            if (!line || line.startsWith('#') || !line.includes('=')) continue;
            const idx = line.indexOf('=');
            const k = line.slice(0, idx).trim();
            const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
            if (k && v && !process.env[k]) process.env[k] = v;
        }
    } catch (err) {
        console.warn('No se pudo leer .env:', err.message);
    }
}
loadEnvFile();

const MIME_TYPES = {
    '.html': 'text/html; charset=UTF-8',
    '.js': 'application/javascript; charset=UTF-8',
    '.css': 'text/css; charset=UTF-8',
    '.json': 'application/json; charset=UTF-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

const DIRECTOR_KEYWORDS = [
    'realizador',
    'switcher',
    'dirección de cámaras',
    'direccion de camaras',
    'director de cámaras',
    'director de camaras'
];

function handleCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-Requested-With');
}

function sendJson(res, status, payload) {
    handleCorsHeaders(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8' });
    res.end(JSON.stringify(payload));
}

async function ejecutarSyncLocal() {
    const appId = (process.env.PCO_APP_ID || '').trim();
    const secret = (process.env.PCO_SECRET || '').trim();
    const projectId = (process.env.FIREBASE_PROJECT_ID || 'gestion-decamaras').trim();

    if (!appId || !secret) {
        throw new Error('Configura PCO_APP_ID y PCO_SECRET en el archivo .env local.');
    }

    const authHeader = 'Basic ' + Buffer.from(`${appId}:${secret}`).toString('base64');
    const firestoreBaseUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 2);
    const afterDate = d.toISOString().slice(0, 10);
    const syncedAt = new Date().toISOString();

    async function pcoGet(apiPath) {
        const resp = await fetch(`https://api.planningcenteronline.com${apiPath}`, {
            headers: {
                Authorization: authHeader,
                'User-Agent': 'GestionCamarasMedia-LocalServer/2.0',
                Accept: 'application/json'
            }
        });
        if (!resp.ok) {
            throw new Error(`Planning Center API (${resp.status}) en ${apiPath}`);
        }
        return resp.json();
    }

    const stData = await pcoGet('/services/v2/service_types?per_page=100');
    const serviceTypes = stData.data || [];

    const plansPerService = await Promise.all(
        serviceTypes.map(async (st) => {
            const stId = String(st.id);
            const stName = st.attributes?.name || stId;
            try {
                const plansData = await pcoGet(
                    `/services/v2/service_types/${stId}/plans?filter=after&after=${afterDate}&order=sort_date&per_page=6`
                );
                return (plansData.data || []).map((plan) => ({ stId, stName, plan }));
            } catch {
                return [];
            }
        })
    );

    const flatPlans = plansPerService.flat();
    const planesProcesados = await Promise.all(
        flatPlans.map(async ({ stId, stName, plan }) => {
            const planId = String(plan.id);
            const attrs = plan.attributes || {};
            let teamMembers = [];
            try {
                const sched = await pcoGet(`/services/v2/service_types/${stId}/plans/${planId}/team_members?per_page=100`);
                teamMembers = sched.data || [];
            } catch {
                teamMembers = [];
            }

            const camarografos = [];
            const directores = [];
            for (const tm of teamMembers) {
                const ta = tm.attributes || {};
                const rawPos = (ta.team_position_name || '').trim();
                const pos = rawPos.toLowerCase();
                const name = (ta.name || '').trim();
                const status = ta.status || 'U';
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
                syncedAt
            };
        })
    );

    const activeIds = new Set(planesProcesados.map((p) => p.planId));
    let expiredIds = [];
    if (activeIds.size > 0) {
        const listRes = await fetch(`${firestoreBaseUrl}/pco_planes?pageSize=300`);
        if (listRes.ok) {
            const listData = await listRes.json();
            const existingIds = (listData.documents || []).map((doc) => doc.name.split('/').pop());
            expiredIds = existingIds.filter((id) => !activeIds.has(id));
        }
    }

    const docPrefix = `projects/${projectId}/databases/(default)/documents/pco_planes`;
    const writes = planesProcesados.map((p) => ({
        update: {
            name: `${docPrefix}/${p.planId}`,
            fields: {
                planId: { stringValue: String(p.planId) },
                serviceTypeId: { stringValue: String(p.serviceTypeId) },
                serviceName: { stringValue: String(p.serviceName) },
                dates: { stringValue: String(p.dates) },
                sortDate: { stringValue: String(p.sortDate || '') },
                title: { stringValue: String(p.title || '') },
                totalCamaras: { integerValue: String(p.totalCamaras) },
                camarografosJson: { stringValue: p.camarografosJson },
                directoresJson: { stringValue: p.directoresJson },
                syncedAt: { stringValue: String(p.syncedAt) }
            }
        }
    }));
    for (const id of expiredIds) {
        writes.push({ delete: `${docPrefix}/${id}` });
    }

    if (writes.length > 0) {
        const commitRes = await fetch(`${firestoreBaseUrl}:commit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ writes })
        });
        if (!commitRes.ok) {
            throw new Error(`Error al escribir en Firestore (${commitRes.status})`);
        }
    }

    planesProcesados.sort((a, b) => (a.sortDate || '').localeCompare(b.sortDate || ''));
    return {
        ok: true,
        synced: planesProcesados.length,
        deleted: expiredIds.length,
        syncedAt,
        planes: planesProcesados
    };
}

const server = http.createServer(async (req, res) => {
    handleCorsHeaders(res);

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    // ================== SYNC DIRECTO LOCAL (DESDE .env) ==================
    if (parsedUrl.pathname === '/api/sync-pco' && req.method === 'POST') {
        try {
            const result = await ejecutarSyncLocal();
            sendJson(res, 200, result);
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err.message });
        }
        return;
    }

    // ================== PROXY PLANNING CENTER ==================
    if (parsedUrl.pathname.startsWith('/pco-api')) {
        const targetPath = parsedUrl.pathname.replace(/^\/pco-api/, '') + parsedUrl.search;
        const targetUrl = 'https://api.planningcenteronline.com' + targetPath;

        const forwardHeaders = { ...req.headers };
        delete forwardHeaders.host;
        forwardHeaders['user-agent'] = 'GestionCamarasMedia-Proxy/2.0';

        const pcoReq = https.request(targetUrl, {
            method: req.method,
            headers: forwardHeaders
        }, (pcoRes) => {
            handleCorsHeaders(res);
            res.writeHead(pcoRes.statusCode, pcoRes.headers);
            pcoRes.pipe(res);
        });

        pcoReq.on('error', (err) => {
            console.error('Error al conectar con Planning Center:', err.message);
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Proxy error', details: err.message }));
        });

        req.pipe(pcoReq);
        return;
    }

    // ================== ARCHIVOS ESTÁTICOS ==================
    let filePath = path.join(ROOT_DIR, parsedUrl.pathname === '/' ? 'index.html' : parsedUrl.pathname);

    if (!filePath.startsWith(ROOT_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }

    fs.stat(filePath, (err, stats) => {
        if (err || !stats.isFile()) {
            filePath = path.join(ROOT_DIR, 'index.html');
        }

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';

        fs.readFile(filePath, (readErr, content) => {
            if (readErr) {
                res.writeHead(500);
                res.end('Error interno del servidor');
                return;
            }
            res.writeHead(200, { 'Content-Type': contentType });
            res.end(content);
        });
    });
});

server.listen(PORT, () => {
    console.log(`\n======================================================`);
    console.log(`  🎥 Sistema de Gestión de Cámaras Media`);
    console.log(`  🌐 Web App:    http://localhost:${PORT}`);
    console.log(`  ⚡ Sync API:   http://localhost:${PORT}/api/sync-pco`);
    console.log(`  ⚡ PCO Proxy:  http://localhost:${PORT}/pco-api/`);
    console.log(`======================================================\n`);
});
