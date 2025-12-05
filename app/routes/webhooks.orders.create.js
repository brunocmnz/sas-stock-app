// app/routes/webhooks.orders.create.js
import crypto from "crypto";
import shopify, { sessionStorage } from "../shopify.server.js";

/**
 * Verifica o HMAC do webhook usando o segredo da LOJA (SHOPIFY_WEBHOOK_SECRET)
 */
function verifyShopifyWebhook(rawBody, hmacHeader) {
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
  if (!secret) {
    console.error("SHOPIFY_WEBHOOK_SECRET não definido no .env");
    return false;
  }

  if (!hmacHeader) {
    console.error("Header x-shopify-hmac-sha256 ausente");
    return false;
  }

  const digest = crypto
    .createHmac("sha256", secret)
    .update(rawBody, "utf8")
    .digest("base64");

  // Comparação segura para evitar timing attacks
  const safeCompare = crypto.timingSafeEqual(
    Buffer.from(digest, "utf8"),
    Buffer.from(hmacHeader, "utf8"),
  );

  if (!safeCompare) {
    console.error("HMAC inválido. Calculado:", digest, "Recebido:", hmacHeader);
  }

  return safeCompare;
}

/**
 * Faz uma chamada simples ao Admin GraphQL usando fetch + sessão offline.
 */
async function adminGraphql({ shop, accessToken }, query, variables = {}) {
  const API_VERSION = "2025-01"; // January25

  const resp = await fetch(
    `https://${shop}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": accessToken,
      },
      body: JSON.stringify({ query, variables }),
    },
  );

  if (!resp.ok) {
    const text = await resp.text();
    console.error(
      "❌ Erro HTTP chamando Admin GraphQL:",
      resp.status,
      resp.statusText,
      text,
    );
    throw new Error(`Admin GraphQL HTTP ${resp.status}`);
  }

  const json = await resp.json();
  if (json.errors) {
    console.error("❌ Erros GraphQL:", JSON.stringify(json.errors, null, 2));
  }
  return json;
}

/**
 * Loader: GET /webhooks/orders/create  (teste rápido de rota)
 */
export async function loader() {
  console.log(
    ">>> [LOADER] GET recebido em /webhooks/orders/create (teste de rota)",
  );
  return new Response("OK - loader /webhooks/orders/create", { status: 200 });
}

/**
 * Action: POST /webhooks/orders/create
 * Usado pelo webhook de Order creation da LOJA (Settings → Notifications).
 */
export async function action({ request }) {
  console.log(
    "=== [WEBHOOK] Requisição recebida em /webhooks/orders/create (POST) ===",
  );
  console.log("Método:", request.method);

  const hmacHeader = request.headers.get("x-shopify-hmac-sha256") || "";
  const topic = request.headers.get("x-shopify-topic") || "";
  const shop = request.headers.get("x-shopify-shop-domain") || "";

  console.log("[WEBHOOK] Header topic:", topic);
  console.log("[WEBHOOK] Header shop:", shop);

  const rawBody = await request.text();

  // 1) Validar HMAC com o segredo da LOJA
  const valid = verifyShopifyWebhook(rawBody, hmacHeader);
  if (!valid) {
    console.error("Webhook com assinatura inválida. Retornando 401.");
    return new Response("unauthorized", { status: 401 });
  }

  // 2) Tentar fazer parse do JSON
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    console.error("Erro ao fazer JSON.parse do body do webhook:", e);
    return new Response("invalid-json", { status: 400 });
  }

  // 3) Verificar se é mesmo orders/create
  if (!topic.toLowerCase().includes("orders/create")) {
    console.log(
      "[WEBHOOK] Tópico não é orders/create, ignorando:",
      topic,
    );
    return new Response("ignored", { status: 200 });
  }

  // 4) Logar os dados importantes do pedido
  console.log("==== ORDERS_CREATE RECEBIDO (Webhook da LOJA) ====");
  console.log("Loja (header):", shop);
  console.log("Order ID (numérico):", payload.id);
  console.log("Order name:", payload.name);
  console.log("Location ID (se POS):", payload.location_id);
  console.log("Total:", payload.total_price, payload.currency);

  console.log("Line items:");
  for (const item of payload.line_items || []) {
    console.log(
      `  - ${item.name} | variant_id=${item.variant_id} | qty=${item.quantity}`,
    );
  }

  // ------------------------------
  // 1) Extrair IDs essenciais do pedido
  // ------------------------------
  const orderLocationId = payload.location_id;
  const lineItems = payload.line_items || [];

  if (!orderLocationId) {
    console.log(
      "⚠️ Order sem location_id (provavelmente não é POS). Não será analisada para reposição.",
    );
    console.log("==== FIM ORDERS_CREATE ====");
    return new Response("ok", { status: 200 });
  }

  console.log(">>> Analisando reposição para LOCATION:", orderLocationId);

  try {
    // ------------------------------
    // 2) Obter sessão OFFLINE da loja para Admin API
    // ------------------------------
    const sessions = await sessionStorage.findSessionsByShop(shop);
    const offlineSession = sessions?.find((s) => !s.isOnline);

    if (!offlineSession) {
      console.error(
        "❌ Nenhuma sessão offline encontrada para a loja",
        shop,
        "- verifique se o app foi instalado com sucesso.",
      );
      return new Response("no-offline-session", { status: 500 });
    }

    // ------------------------------
    // 3) BUSCAR O METAFIELD DA LOCATION
    // ------------------------------
    const locationGid = `gid://shopify/Location/${orderLocationId}`;

    const metafieldQuery = `
      query getLocationStockVariants($id: ID!) {
        location(id: $id) {
          id
          metafield(namespace: "custom", key: "location_stock_variant") {
            id
            type
            value
            references(first: 250) {
              nodes {
                ... on Metaobject {
                  id
                  type
                  fields {
                    key
                    value
                    reference {
                      ... on ProductVariant {
                        id
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    `;

    const locationData = await adminGraphql(
      { shop, accessToken: offlineSession.accessToken },
      metafieldQuery,
      { id: locationGid },
    );

    const metaobjects =
      locationData?.data?.location?.metafield?.references?.nodes || [];

    console.log(
      ">>> Metaobjects carregados para a location:",
      metaobjects.length,
    );

    // ----------------------------------
    // 4) Para cada item da order:
    //    - encontrar metaobject correspondente ao variant
    //    - pegar min/max
    //    - pegar estoque atual
    // ----------------------------------

    for (const item of lineItems) {
      const variantId = item.variant_id;

      // Alguns line_items (ex: custom items) podem não ter variant_id
      if (!variantId) {
        console.log("\n=== ITEM (sem variant_id, ignorado) ===");
        console.log("Nome:", item.name);
        console.log("Qty:", item.quantity);
        continue;
      }

      const variantGid = `gid://shopify/ProductVariant/${variantId}`;

      console.log("\n=== ITEM ===");
      console.log("Variant ID (numérico):", variantId);
      console.log("Variant GID:", variantGid);
      console.log("Nome:", item.name);
      console.log("Qty:", item.quantity);

      // 4.1 — Achar metaobject dessa variant
      const matchingMeta = metaobjects.find((mo) => {
        const variantField = mo.fields?.find((f) => f.key === "variant");
        return variantField?.reference?.id === variantGid;
      });

      if (!matchingMeta) {
        console.log(
          "❌ Nenhum metaobject MIN/MAX encontrado para essa variant.",
        );
        console.log("=== FIM ITEM ===");
        continue;
      }

      const min = matchingMeta.fields.find((f) => f.key === "min")?.value;
      const max = matchingMeta.fields.find((f) => f.key === "max")?.value;

      console.log("MIN:", min);
      console.log("MAX:", max);

      // ----------------------------------
      // 4.2 — Buscar o INVENTORY ITEM ID
      // ----------------------------------
      const inventoryItemQuery = `
        query getInventoryItem($variantId: ID!) {
          productVariant(id: $variantId) {
            inventoryItem {
              id
            }
          }
        }
      `;

      const invData = await adminGraphql(
        { shop, accessToken: offlineSession.accessToken },
        inventoryItemQuery,
        { variantId: variantGid },
      );

      const inventoryItemId =
        invData?.data?.productVariant?.inventoryItem?.id;

      if (!inventoryItemId) {
        console.log(
          "❌ Não foi possível obter inventoryItem.id para a variant.",
        );
        console.log("=== FIM ITEM ===");
        continue;
      }

      // ----------------------------------
      // 4.3 — Buscar ESTOQUE na LOCATION
      // ----------------------------------
      const invLevelQuery = `
        query getInventoryLevel($inventoryItemId: ID!, $locationId: ID!) {
          inventoryLevel(inventoryItemId: $inventoryItemId, locationId: $locationId) {
            available
          }
        }
      `;

      const invLevelData = await adminGraphql(
        { shop, accessToken: offlineSession.accessToken },
        invLevelQuery,
        {
          inventoryItemId,
          locationId: locationGid,
        },
      );

      const currentStock =
        invLevelData?.data?.inventoryLevel?.available ?? null;

      console.log("ESTOQUE ATUAL NA LOCATION:", currentStock);

      console.log("=== FIM ITEM ===");
    }

    console.log("==== FIM ORDERS_CREATE ====");
    return new Response("ok", { status: 200 });
  } catch (error) {
    console.error("❌ ERRO inesperado ao processar ORDERS_CREATE:", error);
    return new Response("internal-error", { status: 500 });
  }
}
