# Gestión Cámaras Media

Sistema web de gestión, planificación de camarógrafos y control de ISOs de cámaras para los servicios de PAS Media, con sincronización directa de **Planning Center Online (PCO) Services**.

---

## 🔑 Sincronización con Planning Center Online (Services)

La aplicación utiliza tus **Personal Access Tokens** oficiales de Planning Center:
👉 [https://api.planningcenteronline.com/personal_access_tokens](https://api.planningcenteronline.com/personal_access_tokens)

### Opción 1 (Recomendada): Cloudflare Worker gratuito (1 clic, ~2 segundos)
Permite sincronizar en vivo desde GitHub Pages al presionar **Importar de Plan (Services)** o **Actualizar desde Services**, manteniendo las credenciales protegidas como **Secrets** fuera del repositorio público y limpiando automáticamente los planes vencidos:

1. Entra a [https://dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages** → **Create** → **Create Worker**.
2. Nómbralo (ej. `pasmedia-pco-sync`) y haz clic en **Deploy**.
3. Abre **Edit code**, pega el contenido de [`cloudflare-worker.js`](./cloudflare-worker.js) y presiona **Deploy**.
4. Ve a **Settings → Variables and Secrets → Add** y crea dos **Secrets**:
   - `PCO_APP_ID`: tu Application ID de Planning Center.
   - `PCO_SECRET`: tu Secret de Planning Center.
5. Copia la URL del Worker (`https://pasmedia-pco-sync.<tu-usuario>.workers.dev`), abre la app como **Admin**, haz clic en **Importar de Plan (Services)** (o en el ícono de engranaje `⚙️`), pega la URL y presiona **Probar y Guardar**.

---

### Opción 2: Servidor Local en PC
Coloca tus credenciales en `.env` (ignorado por Git):
```env
PCO_APP_ID=tu_application_id
PCO_SECRET=tu_secret
FIREBASE_PROJECT_ID=gestion-decamaras
```
E inicia el servidor local:
```bash
npm start
```
Abre `http://localhost:3000` y presiona **Importar de Plan (Services)**; el servidor usará `/api/sync-pco` directamente.

---

### Opción 3: Sincronización Manual por Terminal o GitHub Actions
```bash
python3 scripts/sync_pco.py
```
(Lee `.env` automáticamente, o acepta `python3 scripts/sync_pco.py <APP_ID> <SECRET>`.)

---

## 📹 Planificación de Cámaras e ISOs

Cada cámara en la pestaña de planificación permite:
- Asignar camarógrafo y capacitador.
- **Seleccionar el perfil ISO** (por ejemplo: *ISO 100*, *ISO 200*, *ISO 400*, *ISO 800*, *ISO 1600*, *ISO 3200*, o valor personalizado).
- Guardar la asignación y visualizar el historial con insignias detalladas de ISO por servicio.
