// app/server/locationVariantPolicy.server.js
import { adminGraphQL } from "./graphql.server.js";

/**
 * Lê o metafield custom.location_stock_variant de uma Location
 * e devolve:
 *
 * {
 *   locationId: "...",
 *   locationName: "...",
 *   byVariantId: {
 *     "gid://shopify/ProductVariant/...": { min: 5, max: 10 },
 *     ...
 *   }
 * }
 */
export async function getLocationVariantStockPolicy(session, locationId) {
  const query = `
    query LocationVariantStock($locationId: ID!) {
      location(id: $locationId) {
        id
        name
        variantStock: metafield(
          namespace: "custom",
          key: "location_stock_variant"
        ) {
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
                      sku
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

  const json = await adminGraphQL(session, query, { locationId });
  const loc = json.data?.location;
  if (!loc) {
    throw new Error(`Location não encontrada: ${locationId}`);
  }

  const refConnection = loc.variantStock?.references;
  const nodes = refConnection?.nodes || [];

  const byVariantId = {};

  for (const node of nodes) {
    if (!node?.fields) continue;

    const variantField = node.fields.find((f) => f.key === "variant");
    const minField = node.fields.find((f) => f.key === "min");
    const maxField = node.fields.find((f) => f.key === "max");

    const variantId = variantField?.reference?.id;
    if (!variantId) continue;

    const min = minField?.value != null ? Number(minField.value) : null;
    const max = maxField?.value != null ? Number(maxField.value) : null;

    byVariantId[variantId] = {
      min: Number.isFinite(min) ? min : null,
      max: Number.isFinite(max) ? max : null,
    };
  }

  return {
    locationId: loc.id,
    locationName: loc.name,
    byVariantId,
  };
}
