#!/bin/bash
# Reinstala Mezquita PDF en el iPhone (por cable o por Wi-Fi) y renueva los 7 días
# de la firma gratuita.
#   Doble clic en Finder (o ./ReinstalarEnIPhone.command)  → reinstala ahora
#   ./ReinstalarEnIPhone.command --auto  → modo automático (tarea diaria): solo actúa si
#       han pasado 5 días o más desde la última vez y avisa con una notificación.
set -o pipefail
export PATH="$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:$PATH"
cd "$(dirname "$0")/web" || exit 1

AUTO=0; [ "$1" == "--auto" ] && AUTO=1
DATOS="$HOME/Library/Application Support/MezquitaPDF"
MARCA="$DATOS/ultima_reinstalacion_iphone"
DIAS_MIN=5
mkdir -p "$DATOS"

avisar() {  # título, mensaje
  osascript -e "display notification \"$2\" with title \"$1\" sound name \"default\"" >/dev/null 2>&1 || true
}
terminar() {  # código
  [ $AUTO -eq 0 ] && { read -n 1 -s -r -p "Pulsa una tecla para cerrar…" || true; echo; }
  exit "$1"
}

if [ $AUTO -eq 1 ] && [ -f "$MARCA" ]; then
  ultima=$(cat "$MARCA"); ahora=$(date +%s)
  dias=$(( (ahora - ultima) / 86400 ))
  if [ $dias -lt $DIAS_MIN ]; then
    echo "$(date '+%F %T') · Última reinstalación hace $dias día(s): no hace falta."
    exit 0
  fi
fi

echo "$(date '+%F %T') · 📱 Buscando el iPhone (mismo Wi-Fi y desbloqueado, o por cable)…"
TMP="$(mktemp)"
xcrun devicectl list devices --json-output "$TMP" >/dev/null 2>&1 || true
IPHONE="$(/usr/bin/python3 - "$TMP" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit()
for x in d.get("result", {}).get("devices", []):
    hw, c = x.get("hardwareProperties", {}), x.get("connectionProperties", {})
    # Xcode 27 ya no marca los dispositivos reales como «physical»: basta con que no sea un simulador.
    # Solo el iPhone: un iPad también es «iOS» y puede salir antes en la lista.
    if hw.get("reality") != "simulated" and hw.get("deviceType") == "iPhone" and c.get("pairingState") == "paired":
        print(hw.get("udid", ""), c.get("tunnelState", "")); break
PY
)"
rm -f "$TMP"
UDID="${IPHONE%% *}"; TUNEL="${IPHONE#* }"
if [ -z "$UDID" ] || [ "$TUNEL" == "unavailable" ]; then
  echo "❌ No encuentro el iPhone."
  avisar "Mezquita PDF" "No encuentro tu iPhone para renovar la app. Desbloquéalo en el mismo Wi-Fi y abre ReinstalarEnIPhone.command"
  terminar 1
fi

# Copia automática: trae la última versión publicada en GitHub antes de compilar
if [ $AUTO -eq 1 ] && [ -d ../.git ]; then
  git -C .. pull --ff-only -q >/dev/null 2>&1 && echo "↻ Código actualizado desde GitHub" || echo "(sin actualizar desde GitHub)"
  npm ci --silent >/dev/null 2>&1 || true
fi

echo "🔨 Compilando y firmando (renueva el permiso de 7 días)…"
LOG_COMPILACION="$DATOS/compilacion_iphone.log"
# Los 7 días cuentan desde que Apple crea el perfil de firma, no desde la instalación: si Xcode
# reutiliza el que tiene guardado, reinstalar no alarga nada. Se aparta el de la app para que pida
# uno nuevo (hace falta la cuenta puesta en Xcode) y, si la compilación falla, se devuelve.
PERFILES="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
APARTADOS="$(mktemp -d)"
if [ -d "$PERFILES" ]; then
  for f in "$PERFILES"/*.mobileprovision; do
    [ -f "$f" ] || continue
    security cms -D -i "$f" 2>/dev/null | grep -q "<string>[A-Z0-9]*\.es\.mezquitapdf\.app</string>" && mv "$f" "$APARTADOS/"
  done
fi
devolver_perfiles() { for f in "$APARTADOS"/*.mobileprovision; do [ -f "$f" ] && mv "$f" "$PERFILES/"; done; return 0; }
# npm ci si faltan dependencias o han cambiado (p. ej., el plugin del escáner, plugins/escaner-documentos)
{ [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --silent; } && npm run build --silent >/dev/null && npx cap sync ios >/dev/null \
  && xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug \
       -destination "id=$UDID" -derivedDataPath ios/App/build_dispositivo \
       -allowProvisioningUpdates -allowProvisioningDeviceRegistration -quiet >"$LOG_COMPILACION" 2>&1 || {
  devolver_perfiles
  echo "❌ Falló la compilación (detalles en $LOG_COMPILACION)."
  if grep -q "No Accounts" "$LOG_COMPILACION"; then  # pasa de vez en cuando: Xcode olvida la cuenta
    echo "   Xcode ha perdido tu cuenta de Apple: abre Xcode → Ajustes → Cuentas y vuelve a entrar."
    avisar "Mezquita PDF" "Xcode ha perdido tu cuenta de Apple: abre Xcode → Ajustes → Cuentas y vuelve a entrar para renovar la app del iPhone."
  else
    avisar "Mezquita PDF" "No se pudo preparar la app del iPhone. Abre ReinstalarEnIPhone.command para ver el error."
  fi
  terminar 1
}

rm -rf "$APARTADOS"  # ya hay perfil nuevo: los viejos sobran

APP=ios/App/build_dispositivo/Build/Products/Debug-iphoneos/App.app
# Hasta cuándo vale de verdad, leído del perfil con el que se ha firmado
HASTA="$(security cms -D -i "$APP/embedded.mobileprovision" 2>/dev/null | /usr/bin/python3 -c '
import plistlib, sys
from datetime import timezone
try:
    fin = plistlib.loads(sys.stdin.buffer.read())["ExpirationDate"]  # en UTC, sin zona
    print(fin.replace(tzinfo=timezone.utc).astimezone().strftime("%d-%m a las %H:%M"))
except Exception:
    pass' 2>/dev/null)"
[ -n "$HASTA" ] && PLAZO="hasta el $HASTA" || PLAZO="7 días más"

echo "📲 Instalando en el iPhone…"
if xcrun devicectl device install app --device "$UDID" "$APP" >/dev/null 2>&1; then
  date +%s > "$MARCA"
  echo "✅ Listo: Mezquita PDF está instalada y funcionará $PLAZO."
  [ $AUTO -eq 1 ] && avisar "Mezquita PDF" "App del iPhone renovada: funcionará $PLAZO ✅"
  terminar 0
else
  echo "❌ No se pudo instalar (¿iPhone bloqueado o fuera del Wi-Fi?)."
  avisar "Mezquita PDF" "No se pudo renovar la app del iPhone. Desbloquéalo y abre ReinstalarEnIPhone.command"
  terminar 1
fi
