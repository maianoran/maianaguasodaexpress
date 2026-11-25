# Agua & Soda Express — migración sin facturación Google Cloud

## Cambios de esta entrega
- Se agregó `worker/` con Cloudflare Worker como backend.
- Se conservaron los módulos de negocio originales y se adaptaron las importaciones a una capa REST.
- Se agregó autenticación de solicitudes mediante verificación JWT de Firebase.
- Se agregó adaptador REST de Firestore con lotes, transacciones, consultas y transformaciones comunes.
- Se agregó adaptador REST para crear usuarios y asignar claims mediante Firebase Authentication.
- Se sustituyeron las llamadas `httpsCallable` del frontend por llamadas HTTP autenticadas.
- Se movió la página al directorio `public/` para servirla desde Worker Assets.
- Se eliminó la configuración de despliegue de Firebase Functions.
- Los archivos originales de Functions se conservaron en `legacy/functions/`.

## Pruebas locales realizadas
- `node --check` en los módulos JavaScript del Worker.
- 5 pruebas unitarias del adaptador con respuestas HTTP simuladas: exportaciones, lectura REST, timestamps, transforms, consulta raíz, transacción y Auth REST.
- Estas pruebas son simuladas; no sustituyen una prueba real contra Firebase ni una prueba end-to-end del navegador.

## No probado todavía
La adaptación no se debe considerar lista para producción hasta completar pruebas de integración en un proyecto de prueba. En particular:
1. Confirmar que el endpoint REST de Firebase Auth acepta las operaciones `accounts:update` y `accounts:delete` con el formato del adaptador y el rol IAM asignado.
2. Validar todas las transacciones Firestore, filtros, FieldValue y Timestamp contra Firestore real de prueba.
3. Probar cada endpoint de stock, administración, pagos y migración.
4. Probar el flujo de sesión, claims y permisos de Firestore desde el navegador.
5. Revisar el límite de CPU 10 ms de Workers Free con operaciones reales.
6. Confirmar que el frontend y el backend funcionan en el mismo origen del Worker.

## Precaución
No ejecutar pruebas destructivas ni migraciones contra producción. Hacer primero un proyecto Firebase de prueba y respaldar datos antes de migrar.
