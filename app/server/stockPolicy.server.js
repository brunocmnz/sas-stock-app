// app/server/stockPolicy.server.js
import { adminGraphQL } from "./graphql.server.js";

/**
 * Converte um metafield numérico (string) para inteiro opcional.
 */
function toOptionalInteger(meta) {
  const raw = meta?.value?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

/**
 * (Opcional) Política global de min/target no Shop.
 * Hoje não estamos usando, mas deixo aqui caso você queira no futuro.
 */
export async function getGlobalStockPolicy(session) {
  const query = `
    query {
      shop {
        min: metafield(namespace: "custom", key: "min_stock") { value type }
        target: metafield(namespace: "custom", key: "target_stock") { value type }
      }
    }
  `;

  const json = await adminGraphQL(session, query);
  const shop = json.data?.shop || {};

  return {
    min: toOptionalInteger(shop.min),
    target: toOptionalInteger(shop.target),
  };
}

/**
 * Lê o metafield custom.dc_location_id no Shop e retorna o GID da Location do CD.
 *
 * Aceita:
 * - número (ID numérico da Location)
 * - GID completo gid://shopify/Location/...
 * - nome da Location (case-insensitive)
 */
export async function resolveDistributionCenterLocationGid(session) {
  const query = `
    query {
      a: shop {
        metafield(namespace: "custom", key: "dc_location_id") {
          value
          type
        }
      }
      locations(first: 100) {
        nodes {
          id
          name
        }
      }
    }
  `;

  const json = await adminGraphQL(session, query);
  const dcMeta = json.data?.a?.metafield;
  const locations = json.data?.locations?.nodes || [];

  if (!dcMeta?.value) {
    const err = new Error("Metafield custom.dc_location_id não está definido.");
    err._locations = locations;
    throw err;
  }

  const raw = dcMeta.value.trim();
  const type = dcMeta.type;

  // 1) Se é number -> ID numérico
  if (type === "number_integer" || /^\d+$/.test(raw)) {
    return `gid://shopify/Location/${raw}`;
  }

  // 2) Se já é GID completo
  if (raw.startsWith("gid://shopify/Location/")) {
    return raw;
  }

  // 3) Se é nome da Location
  const matches = locations.filter(
    (loc) => loc.name.toLowerCase() === raw.toLowerCase()
  );

  if (matches.length === 1) {
    return matches[0].id;
  }

  const err = new Error(
    matches.length > 1
      ? `Mais de uma Location com nome '${raw}'.`
      : `Nenhuma Location encontrada com nome '${raw}'.`
  );
  err._locations = locations;
  throw err;
}
