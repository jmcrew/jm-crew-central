# JM Crew Central

Nómina y RH para JM Crew (cliente EcoFlow): checador con selfie y geolocalización,
altas/bajas/reingresos desde 1 empleado sin mínimo, incidencias para aprobación del
administrador, credenciales de empleado en formato EcoFlow y concentrado quincenal
en PowerPoint (formato Attendance JM CREW).

## Uso local

```bash
npm install
node server.js
```

Abre http://localhost:3000 — crea la contraseña de administrador la primera vez.

- Sin `DATABASE_URL` usa SQLite local (`data/jmcrew.db`).
- Con `DATABASE_URL` usa Postgres (Render).

## Despliegue en Render (plan gratuito Hobby)

1. Crea la base de datos Postgres gratuita en Render.
2. Crea un Web Service de Node desde este repositorio.
3. Build: `npm install` — Start: `node server.js`.
4. Variable de entorno `DATABASE_URL` con la conexión de la base de datos.
5. La app abre en la dirección pública que Render te da.

Límites del plan gratuito: el servicio se duerme tras 15 minutos sin uso (tarda
~1 minuto en despertar) y la base de datos Postgres gratuita expira a los 30 días.

## Funciones

- Administrador con contraseña; empleado con código personal de 8 caracteres.
- Checador: entrada y salida con selfie en tienda y geolocalización (la hora la pone el servidor).
- Descanso y capacitación sin fotos.
- Incidencias: faltas, retardos, horas extra, vacaciones, incapacidades y permisos.
- Cuadro de pago en la primera página del concentrado; comprobante de pago al final
  de las fotos de cada trabajador.
- Credenciales: frente EcoFlow (foto, nombre, puesto, NSS, CURP, RFC) y reverso con
  los datos de JM CREW SAS DE CV. Descarga en PNG para imprimir.
- Botones a los portales oficiales IDSE y SAT (se abren en pestaña nueva; la e.firma
  se usa en el portal, la app no la guarda).
- Respaldo completo en JSON desde el panel del administrador.
