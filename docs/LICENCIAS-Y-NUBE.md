# Licencias y respaldo en la nube (Bloque 4C)

## Generar el par de llaves (una sola vez, en la PC del dueño)

```powershell
$env:LICENSE_KEY_PASSPHRASE = "una frase larga que solo tú conozcas"
npm run license -- keygen --out C:\LlavesPOS --embed electron/services/license-public-key.ts
npm run dist
```

- `C:\LlavesPOS\private.pem` es la llave privada (cifrada con la frase). Respáldala fuera de la PC y nunca
  la subas al repositorio (`.gitignore` excluye `*.pem` y `*.key`). Si se pierde, no se pueden emitir más
  licencias para los equipos ya instalados.
- `--embed` reescribe la llave PÚBLICA que viaja en el instalador. `npm run dist` se niega a compilar con
  la llave de ejemplo del repositorio (`scripts/check-license-key.mjs`).

## Emitir licencias

El cliente copia la huella de su equipo en **Licencia** (formato `XXXX-XXXX-XXXX-XXXX-XXXX`).

```powershell
npm run license -- issue --key C:\LlavesPOS\private.pem --type owner_permanent --machine <huella> --customer "Mi tienda"
npm run license -- issue --key C:\LlavesPOS\private.pem --type monthly --machine <huella> --customer "Cliente"   # 30 días
npm run license -- issue --key C:\LlavesPOS\private.pem --type annual  --machine <huella> --customer "Cliente" --expires 2027-12-31
npm run license -- issue --key C:\LlavesPOS\private.pem --type clock_reset --machine <huella> --customer "Cliente"   # ajuste de reloj, 48 h, un solo uso
npm run license -- verify --pub C:\LlavesPOS\public.pem --token <clave> --machine <huella>
```

El cliente pega la clave en **Licencia → Activar**. Mensual y anual tienen 5 días de gracia; después el
sistema queda en solo lectura (consultar, reportes, auditoría, respaldos y activar siguen funcionando).

## Reloj

Si la fecha de Windows retrocede más de 1 h respecto a lo último registrado, o los retrocesos pequeños
suman más de 6 h, el sistema entra en `clock_tampered` (solo lectura). Corregir la fecha lo resuelve. Si
el reloj se ADELANTÓ por error y quedaron registros con fecha futura, emite un `clock_reset` para esa
huella: se aplica una sola vez y dentro de sus 48 h.

## Límites conocidos (licenciamiento offline)

- Quien edite la base SQLite o el `app.asar` a mano puede evadir cualquier licencia offline; el objetivo
  es impedir el abuso casual (copiar la base, atrasar el reloj, reutilizar claves), no un ataque dedicado.
- La huella usa el MachineGuid de Windows: un administrador puede cambiarlo y las VM clonadas lo comparten.
  Cambiar de PC requiere una licencia nueva.
- Un `clock_reset` emitido y NO usado puede aplicarse una vez más tarde si el cliente regresa el reloj a
  su ventana de 48 h. Emítelo solo cuando el cliente esté listo para pegarlo.
- La prueba de 30 días no se firma: se ancla a la base, a una copia en `userData` y al primer registro de
  auditoría. Borrar todo (reinstalar desde cero sin datos) reinicia la prueba.

## Respaldo en la nube (WebDAV)

En **Respaldos → Nube**: URL WebDAV de Nextcloud (`https://…/remote.php/dav/files/<usuario>/`), usuario,
contraseña de aplicación y frase de cifrado (mínimo 12 caracteres). El archivo sube comprimido y cifrado
(AES-256-GCM, llave derivada con scrypt); el servidor nunca ve los datos. **Sin la frase no se puede
restaurar**: guárdala aparte. Las credenciales quedan cifradas con el almacén del sistema (DPAPI).
Solo HTTPS, sin redirecciones y sin direcciones de red privada (salvo marcar «servidor en mi red local»).
