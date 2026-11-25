# Agua & Soda Express — Auditoría V2 (pruebas aisladas con emuladores)

**Objetivo:** probar las operaciones críticas de inventario de V1 en Firebase Emulator Suite sin conectar con la base de datos de producción.

**Estado de esta entrega:** harness de pruebas preparado; no desplegado. Las pruebas nuevas no se han ejecutado en este entorno porque Firebase CLI y los emuladores no están instalados aquí. Deben ejecutarse en Google Cloud Shell mediante `VALIDAR-TODO-FASE2.1.sh`.

## Base utilizada

Esta V2 parte de la V1 entregada para revisión. Conserva sus cambios de frontend y backend, reglas, índices y las 11 pruebas existentes. No altera los datos reales ni configura un proyecto Firebase de producción.

## Cambios añadidos en V2

### 1. Emuladores aislados

`firebase.json` agrega configuración local para:

- Authentication Emulator: `127.0.0.1:9099`.
- Functions Emulator: `127.0.0.1:5001`.
- Pub/Sub Emulator: `127.0.0.1:8085` (para funciones programadas).
- Firestore Emulator: `127.0.0.1:8080`.
- Emulator UI deshabilitada para reducir servicios y puertos innecesarios.

El proyecto usado por los scripts es `demo-agua-soda-express`. No se debe reemplazar por el ID de producción.

### 2. Pruebas de integración de Cloud Functions

Se agregó `tests/stock-control.emulator.test.cjs`. Las pruebas crean empresas, usuarios, perfiles, sucursales e inventarios ficticios dentro de los emuladores y llaman a las funciones callable mediante el Functions Emulator.

Casos cubiertos (6 pruebas automatizadas):

1. Dos solicitudes concurrentes con el mismo ID de transferencia: solo una debe descontar stock y registrar la salida.
2. Reutilización del mismo ID con cantidades distintas: debe rechazarse.
3. Sucursal inexistente: debe rechazarse sin alterar el inventario.
4. Recepción parcial: sin observación debe rechazarse; con observación debe cerrar con diferencia, sumar únicamente lo recibido a la sucursal, registrar el faltante con `impactaStock:false` y evitar nuevos movimientos al repetir la recepción.
5. Recepción completa: debe cerrar como `recibido` sin incidencia de faltante.
6. Encargado de otra sucursal: no puede confirmar la recepción.

Las pruebas eliminan los documentos y usuarios ficticios que ellas mismas crean. No buscan ni eliminan usuarios de producción; se ejecutan contra los emuladores.

### 3. Scripts de ejecución

- `VALIDAR-FUNCIONES-FASE2.1.sh`: instala dependencias de prueba y funciones, valida sintaxis y ejecuta los casos de Cloud Functions dentro de Auth, Firestore y Functions Emulator.
- `VALIDAR-TODO-FASE2.1.sh`: ejecuta validación general y luego las pruebas de reglas y Cloud Functions dentro de una sola sesión de emuladores para evitar arranques duplicados.

## Cómo ejecutar en Cloud Shell

1. Subir y extraer el ZIP en un directorio nuevo.
2. Entrar en `AGUA_SODA_AUDITORIA_CORREGIDA_V2`.
3. Ejecutar:

```bash
bash VALIDAR-TODO-FASE2.1.sh
```

El script requiere Node.js 22 o superior, Firebase CLI y conexión para instalar dependencias/descargar los emuladores si aún no están disponibles.

## Criterios de aprobación

La suite nueva se considera aprobada únicamente si:

- `VALIDAR-FASE2.1.sh` termina con código 0.
- Las 11 pruebas de reglas existentes terminan con `pass 11`, `fail 0`.
- Las 6 pruebas de integración de Cloud Functions terminan con `pass 6`, `fail 0`.
- No hay errores de arranque del emulador Functions ni errores de autenticación.

Los errores `PERMISSION_DENIED` esperados de las pruebas de reglas no equivalen a fallos si cada prueba concluye correctamente.

## Límites y pendientes

Esta V2 agrega pruebas; no afirma haber probado ya el comportamiento real en el emulador. La salida de Cloud Shell es la evidencia necesaria.

Siguen pendientes para una fase posterior, una vez aprobadas las operaciones críticas:

1. Paginación del Kardex e historial de transferencias, con consulta separada para exportación completa.
2. Asignación de encargados mediante Cloud Function transaccional; V1 corrige la selección y el efecto en estado frontend, pero todavía persiste sucursal y perfil mediante los mecanismos actuales de guardado.
3. Cola/serialización de escrituras legacy concurrentes.
4. Pruebas de concurrencia y reglas para la futura asignación transaccional.

## Despliegue

**No ejecutar `firebase deploy` con esta entrega.** Primero se deben completar las pruebas de emulador, revisar la salida y, después, preparar un plan de despliegue separado con respaldo y verificación posterior.
