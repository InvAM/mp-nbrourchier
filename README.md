# Mercado Pago checkout for Systeme.io

*English · [Español](#español)*

A payment gateway for online stores built on Systeme.io in Peru. Systeme.io supports several payment providers but not Mercado Pago for Peru, so these stores had no way to charge Peruvian customers by card or Yape. This app is a standalone, brand-styled checkout that the store links to from an embeddable button. It is in production for two clients.

## How it works

1. **Button on the Systeme.io page.** The store embeds an HTML button holding the order data (title, price, discount, product tags, optional offer). The store owner edits it herself, without touching code.
2. **`POST /api/create-session`.** The server encrypts the order data with **AES-256-GCM** using a secret that never reaches the browser, and returns a tokenised checkout URL. GCM is authenticated encryption: a tampered token fails its auth tag and is rejected.
3. **Checkout page.** `/api/decode-session` decrypts the token, rejects expired sessions (24 h) and sessions that already have an approved payment, and renders the checkout with the store's branding. Card and Yape through the Mercado Pago API directly, not Checkout Bricks, so the page can match each brand.
4. **`POST /api/process-payment`.** Amount, description and product tags are taken from the encrypted session, never from the request body. Requests without a valid session are rejected. Payments are created with an idempotency key.
5. **Access to the product.** When the payment is approved, the buyer is created or updated in Systeme.io and tagged, which triggers the store's own automations (course access, emails).
6. **`POST /api/webhook`.** Mercado Pago notifications are verified against the Mercado Pago API for auditing and reconciliation.

## Stack

Next.js (App Router) on Vercel serverless functions · Mercado Pago SDK · Systeme.io API · Node `crypto` (AES-256-GCM) · Tailwind CSS. Deploys run automatically on every push to `main`.

## Configuration

Environment variables (set them in Vercel, or in `.env.local` for development):

| Variable | Purpose |
| --- | --- |
| `CHECKOUT_SECRET` | Key for the session tokens, at least 32 characters |
| `MERCADOPAGO_ACCESS_TOKEN` | Mercado Pago private access token |
| `NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY` | Mercado Pago public key for the checkout |
| `SYSTEMEIO_API_KEY` | Systeme.io API key, used for tags and contacts |
| `NEXT_PUBLIC_BASE_URL` | Public URL of this deployment |
| `NEXT_PUBLIC_SUCCESS_URL` | Default thank-you page |
| `SERVER_LOGS`, `NEXT_PUBLIC_WEB_LOGS` | Turn server and browser logging on or off |

```bash
pnpm install
pnpm dev     # http://localhost:3000
```

---

## Español

Pasarela de pagos para tiendas en Systeme.io en Perú. Systeme.io no soporta Mercado Pago para Perú, así que estas tiendas no podían cobrar con tarjeta ni con Yape a clientes peruanos. Esta aplicación es un checkout propio, con la marca de cada tienda, al que se llega desde un botón embebido. Está en producción para dos clientas.

**Flujo:** el botón en Systeme.io envía los datos del pedido a `/api/create-session`, que los cifra en el servidor con **AES-256-GCM** y devuelve una URL de checkout con token. El checkout descifra el token, rechaza sesiones vencidas o ya pagadas, y cobra con tarjeta o Yape por la API de Mercado Pago. El monto y los tags siempre salen de la sesión cifrada, nunca del cuerpo de la petición. Cuando el pago queda aprobado, el comprador se etiqueta en Systeme.io, lo que activa las automatizaciones de la tienda (acceso al curso, correos). El webhook de Mercado Pago se usa para auditoría y conciliación.

**Stack:** Next.js en Vercel, SDK de Mercado Pago, API de Systeme.io, AES-256-GCM con `crypto` de Node, Tailwind CSS. Cada push a `main` se despliega automáticamente.
