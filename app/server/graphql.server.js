// app/server/graphql.server.js
import { apiVersion } from "./shopify.server.js";

// Usa a mesma versão da API declarada no shopifyApp
const ADMIN_API_VERSION = apiVersion;

/**
 * Helper para chamar a Admin GraphQL API com a sessão do app.
 */
export async function adminGraphQL(session, query, variables = {}) {
  const url = `https://${session.shop}/admin/api/${ADMIN_API_VERSION}/graphql.json`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": session.accessToken,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `GraphQL HTTP error: ${response.status} ${response.statusText} - ${text}`
    );
  }

  const json = await response.json();
  if (json.errors && json.errors.length > 0) {
    // Não joga imediatamente, mas é bom logar
    console.error("GraphQL errors:", JSON.stringify(json.errors, null, 2));
  }

  return json;
}

/**
 * Constrói um GID em formato Shopify: ex. toGid("Order", 123456789)
 */
export function toGid(entity, id) {
  return `gid://shopify/${entity}/${id}`;
}

/**
 * Query que traz:
 * - order(id)
 * - lineItems (até 100)
 * - variant (com inventoryItem)
 * - inventoryLevels com quantidade 'available' por location
 */
export const ORDER_WITH_LEVELS_QUERY = `
  query OrderItems($orderId: ID!) {
    order(id: $orderId) {
      id
      name
      lineItems(first: 100) {
        edges {
          node {
            quantity
            name
            variant {
              id
              title
              sku
              inventoryItem {
                id
                inventoryLevels(first: 100) {
                  nodes {
                    location {
                      id
                      name
                    }
                    quantities(names: ["available"]) {
                      name
                      quantity
                    }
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
