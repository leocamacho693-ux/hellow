# Hello World; Cup 2026 — Sistema de Asistencia QR

Sistema multi-pantalla en tiempo real para control de asistencia, registro móvil por QR y sorteo de premios para **Hello World; Cup 2026** (Viernes 11 de diciembre · San Cristóbal, Táchira).

## Frontends disponibles

- `/` — Panel principal (Centro de Control)
- `/qr` — Pantalla QR grande (**ASISTENCIA**)
- `/pantalla` — Pantalla en vivo de asistentes (`Asistente 1`, `Asistente 2`, ...)
- `/proyector` — Pantalla gigante para proyector con contador masivo de inscritos en tiempo real
- `/scan` — Formulario móvil de registro al escanear el QR (Nombre, Apellido y Teléfono)
- `/admin` — Panel administrativo protegido con usuario y contraseña, lista completa de inscritos y ruleta de sorteo

## Credenciales del Administrador

Por defecto:
- **Usuario**: `admin`
- **Contraseña**: `HelloWorld2026`

Puedes personalizarlas usando variables de entorno `ADMIN_USER` y `ADMIN_PASS` antes de ejecutar `npm start` (o en Vercel → Settings → Environment Variables).

## Despliegue en Vercel

1. Importa el repositorio en Vercel.
2. En **Storage / Marketplace** dentro del proyecto en Vercel, agrega **Upstash Redis** (o **Vercel KV**) para crear automáticamente las variables `KV_REST_API_URL` y `KV_REST_API_TOKEN` (o `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN`).
3. Opcionalmente configura `ADMIN_USER`, `ADMIN_PASS` y `SESSION_SECRET` en **Environment Variables** y haz **Redeploy**.

## Cómo ejecutar

```bash
npm install
npm start
```

El servidor inicia en `http://localhost:3000` y detecta automáticamente la IP local Wi-Fi para que el código QR sea accesible desde los teléfonos en la misma red.
