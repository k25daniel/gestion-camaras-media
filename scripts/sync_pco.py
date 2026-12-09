#!/usr/bin/env python3
"""
Script de sincronización automática entre Planning Center Online (PCO) Services API
y Google Cloud Firestore para Gestión de Cámaras Media.

Sincroniza:
- Los planes vigentes y futuros (incluyendo el servicio de hoy / fin de semana en curso)
  y sus programaciones (directores, switchers, camarógrafos) a la colección 'pco_planes'.
- Elimina automáticamente los planes vencidos de semanas/meses pasados de 'pco_planes'.
"""

import os
import sys
import base64
import json
import datetime
import urllib.request
import urllib.error
import urllib.parse

# Cargar variables desde archivo .env si existe
if os.path.exists(".env"):
    try:
        with open(".env", "r") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    k, v = k.strip(), v.strip().strip('"').strip("'")
                    if k and v and k not in os.environ:
                        os.environ[k] = v
    except Exception as e:
        print(f"Nota: No se pudo leer .env: {e}")

APP_ID = os.environ.get("PCO_APP_ID")
SECRET = os.environ.get("PCO_SECRET")

# Si se pasan por argumentos de línea de comandos: python3 sync_pco.py [APP_ID] [SECRET]
if (not APP_ID or not SECRET) and len(sys.argv) >= 3:
    APP_ID = sys.argv[1].strip()
    SECRET = sys.argv[2].strip()

PROJECT_ID = os.environ.get("FIREBASE_PROJECT_ID", "gestion-decamaras")

if not APP_ID or not SECRET:
    print("\n❌ Error: Variables de entorno PCO_APP_ID y PCO_SECRET requeridas.")
    print("Puedes proporcionarlas de tres formas:")
    print("  1. Como argumentos: python3 scripts/sync_pco.py <APP_ID> <SECRET>")
    print("  2. En un archivo .env: PCO_APP_ID=tu_id \\n PCO_SECRET=tu_secret")
    print("  3. Como variables de entorno: export PCO_APP_ID=... export PCO_SECRET=...\n")
    sys.exit(1)

FIRESTORE_URL = f"https://firestore.googleapis.com/v1/projects/{PROJECT_ID}/databases/(default)/documents"
auth_header = "Basic " + base64.b64encode(f"{APP_ID}:{SECRET}".encode()).decode()

DIRECTOR_KEYWORDS = [
    "realizador",
    "switcher",
    "dirección de cámaras",
    "direccion de camaras",
    "director de cámaras",
    "director de camaras",
]


def pco_get(url):
    req = urllib.request.Request(url, headers={
        "Authorization": auth_header,
        "User-Agent": "GestionCamarasMedia/2.0",
        "Accept": "application/json",
    })
    try:
        with urllib.request.urlopen(req) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        print(f"Error HTTP {e.code} al consultar {url}: {e.read().decode()}")
        return None
    except Exception as e:
        print(f"Error al consultar {url}: {e}")
        return None


def firestore_list_ids(collection):
    ids = []
    page_token = ""
    while True:
        token_param = f"&pageToken={urllib.parse.quote(page_token)}" if page_token else ""
        url = f"{FIRESTORE_URL}/{collection}?pageSize=300{token_param}"
        req = urllib.request.Request(url)
        with urllib.request.urlopen(req) as resp:
            data = json.loads(resp.read().decode())
        for doc in data.get("documents", []):
            name = doc.get("name", "")
            doc_id = name.split("/")[-1] if "/" in name else ""
            if doc_id:
                ids.append(doc_id)
        page_token = data.get("nextPageToken", "")
        if not page_token:
            break
    return ids


def firestore_commit_planes(planes, expired_ids):
    doc_prefix = f"projects/{PROJECT_ID}/databases/(default)/documents/pco_planes"
    writes = []

    for p in planes:
        writes.append({
            "update": {
                "name": f"{doc_prefix}/{p['planId']}",
                "fields": {
                    "planId": {"stringValue": str(p["planId"])},
                    "serviceTypeId": {"stringValue": str(p["serviceTypeId"])},
                    "serviceName": {"stringValue": str(p["serviceName"])},
                    "dates": {"stringValue": str(p["dates"])},
                    "sortDate": {"stringValue": str(p["sortDate"])},
                    "title": {"stringValue": str(p["title"])},
                    "totalCamaras": {"integerValue": str(p["totalCamaras"])},
                    "camarografosJson": {"stringValue": p["camarografosJson"]},
                    "directoresJson": {"stringValue": p["directoresJson"]},
                    "syncedAt": {"stringValue": str(p["syncedAt"])},
                },
            }
        })

    for doc_id in expired_ids:
        writes.append({
            "delete": f"{doc_prefix}/{doc_id}"
        })

    if not writes:
        return True

    url = f"{FIRESTORE_URL}:commit"
    payload = json.dumps({"writes": writes}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req) as resp:
        resp.read()
    return True


def sync_pco():
    print("=== Iniciando sincronización Planning Center Services -> Firestore ===")
    after_date = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=2)).strftime("%Y-%m-%d")
    synced_at = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")

    print(f"\n--- Sincronizando Planes y Asignaciones (desde {after_date}) ---")
    service_types_data = pco_get("https://api.planningcenteronline.com/services/v2/service_types?per_page=100")
    if not service_types_data or "data" not in service_types_data:
        print("No se pudieron obtener Service Types.")
        sys.exit(1)

    st_map = {}
    for st in service_types_data["data"]:
        st_map[st["id"]] = st["attributes"]["name"]

    planes_procesados = []
    for st_id, st_name in st_map.items():
        plans_data = pco_get(
            f"https://api.planningcenteronline.com/services/v2/service_types/{st_id}/plans"
            f"?filter=after&after={after_date}&order=sort_date&per_page=6"
        )
        if not plans_data or "data" not in plans_data:
            continue

        for plan in plans_data["data"]:
            plan_id = str(plan["id"])
            plan_attrs = plan.get("attributes", {})
            dates = plan_attrs.get("dates") or ""
            sort_date = plan_attrs.get("sort_date") or ""
            title = plan_attrs.get("title") or ""

            sched_data = pco_get(
                f"https://api.planningcenteronline.com/services/v2/service_types/{st_id}/plans/{plan_id}/team_members?per_page=100"
            )

            camarografos = []
            directores = []

            if sched_data and "data" in sched_data:
                for tm in sched_data["data"]:
                    t_attrs = tm.get("attributes", {})
                    raw_pos = (t_attrs.get("team_position_name") or "").strip()
                    pos = raw_pos.lower()
                    name = (t_attrs.get("name") or "").strip()
                    status = t_attrs.get("status") or "U"

                    if not name:
                        continue

                    if any(kw in pos for kw in DIRECTOR_KEYWORDS):
                        directores.append({"name": name, "position": raw_pos, "status": status})
                    elif (
                        pos in ["cámaras", "camaras"]
                        or pos.startswith("cámara")
                        or pos.startswith("camara")
                        or "camarografo" in pos
                        or "camarógrafo" in pos
                    ):
                        camarografos.append({"name": name, "position": raw_pos, "status": status})

            planes_procesados.append({
                "planId": plan_id,
                "serviceTypeId": str(st_id),
                "serviceName": str(st_name),
                "dates": str(dates),
                "sortDate": str(sort_date),
                "title": str(title),
                "totalCamaras": len(camarografos),
                "camarografosJson": json.dumps(camarografos, ensure_ascii=False),
                "directoresJson": json.dumps(directores, ensure_ascii=False),
                "syncedAt": synced_at,
            })
            print(f"✓ Plan {st_name} ({dates}): {len(camarografos)} cámaras, {len(directores)} directores")

    active_ids = {p["planId"] for p in planes_procesados}
    expired_ids = []
    if active_ids:
        existing_ids = firestore_list_ids("pco_planes")
        expired_ids = [doc_id for doc_id in existing_ids if doc_id not in active_ids]

    firestore_commit_planes(planes_procesados, expired_ids)

    print(
        f"\n✓ Proceso finalizado: {len(planes_procesados)} planes sincronizados "
        f"y {len(expired_ids)} planes vencidos eliminados de Firestore."
    )


if __name__ == "__main__":
    sync_pco()
