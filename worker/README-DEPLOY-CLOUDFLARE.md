# Agua & Soda Express — despliegue sin facturación de Google Cloud

## Arquitectura

- Frontend estático servido por Cloudflare Worker Assets.
- Backend HTTP en Cloudflare Workers.
- Firebase Authentication (email/contraseña) se conserva.
- Cloud Firestore se conserva en el plan Spark.
- No se despliega Firebase Cloud Functions.
- El Worker usa Firebase REST APIs con una cuenta de servicio guardada como secreto. La cuenta de servicio no es una cuenta de facturación.

## Límites importantes

Este diseño elimina la necesidad de vincular una cuenta de facturación de Google Cloud, pero no elimina los límites gratuitos. Firestore Spark tiene cuotas: 1 GiB almacenado, 50.000 lecturas/día, 20.000 escrituras/día, 20.000 eliminaciones/día y 10 GiB/mes de salida. Si se exceden, el producto puede quedar detenido hasta el siguiente ciclo; no hay garantía de disponibilidad ilimitada.

Cloudflare Workers Free tiene límites de solicitudes y CPU. El plan Free documenta 100.000 solicitudes/día y 10 ms de CPU por invocación. Algunas migraciones grandes o lotes pueden superar los límites y requerir dividirse en trabajos más pequeños.

## Requisitos previos de Google (sin billing)

1. Mantener el proyecto Firebase `maianaguasodaexpress` en Spark.
2. Confirmar que Firestore está creado y que el proveedor Email/Password de Authentication está habilitado.
3. Crear una cuenta de servicio en IAM con permisos mínimos:
   - Cloud Datastore User (para leer/escribir Firestore).
   - Firebase Authentication Admin (para crear/desactivar usuarios y claims).
4. Crear una clave JSON de esa cuenta de servicio y guardarla fuera del repositorio. Nunca subirla a GitHub.
5. Obtener la Web API Key de Firebase desde la configuración de la aplicación web.

La cuenta de servicio y sus permisos no requieren habilitar Cloud Functions, Cloud Run ni facturación, pero la organización puede bloquear la creación de claves de servicio. Si la política bloquea claves, no desplegar hasta configurar una alternativa segura.

## Operaciones de migración masiva

Las funciones de migración masiva se conservan como código de referencia, pero no se publican como rutas HTTP en Workers Free. Su procesamiento puede superar el límite de CPU y subsolicitudes del plan gratuito. Si hay datos legacy pendientes, deben migrarse por lotes pequeños con una herramienta administrativa aislada y pruebas previas.

## Instalar y probar

Desde `worker/`:

```bash
npm install
npm run dev
```

En otra terminal, define secretos locales en `.dev.vars` (no subirlo):

```dotenv
FIREBASE_PROJECT_ID=maianaguasodaexpress
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}
ALLOWED_ORIGIN=http://localhost:8787
```

`FIREBASE_SERVICE_ACCOUNT_JSON` debe ser el JSON completo. Para evitar errores de comillas, usa `wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON` al desplegar.

## Despliegue

```bash
npx wrangler login
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
npx wrangler deploy
```

Luego abre la URL `https://agua-soda-express.<tu-subdominio>.workers.dev/health`. El frontend y el backend se sirven desde el mismo Worker; no necesitas configurar una URL API adicional.

## Importante: no desplegar Firestore Rules todavía

El frontend sigue usando Firestore directamente para suscripciones, documentos y lecturas en tiempo real. Las reglas actuales se conservan en la raíz. Primero hay que probar el Worker y comprobar que las reglas existentes siguen aceptando los tokens y claims actuales. No ejecutar `firebase deploy --only functions`.

## Cron

El Worker tiene un cron diario a las 07:30 UTC, equivalente a las 04:30 de Argentina. Ejecuta la suspensión automática de empresas vencidas. Confirma la zona horaria y el trigger después del primer despliegue.

## Estado de la migración

Este paquete incluye un adaptador REST para Firestore y Firebase Auth y conserva la lógica de negocio original. Es una migración de compatibilidad que requiere pruebas de integración contra un proyecto de prueba antes de utilizarse con datos reales. No ejecutar operaciones destructivas ni crear usuarios reales durante la validación inicial.
