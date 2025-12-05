// app/server/inventoryTransfers.server.js
import { adminGraphQL } from "./graphql.server.js";

export const DRAFT_REFERENCE_PREFIX = "AUTO-REP:";

/**
 * Garante que cada inventoryItem está ativado no CD.
 * Usa a mutation inventoryActivate; ignora "already active".
 */
export async function ensureInventoryActivatedAtOrigin(
  session,
  inventoryItems,
  originLocationId
) {
  const mutation = `
    mutation Activate($inventoryItemId: ID!, $locationId: ID!) {
      inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) {
        userErrors {
          field
          message
        }
      }
    }
  `;

  for (const item of inventoryItems) {
    const variables = {
      inventoryItemId: item.inventoryItemId,
      locationId: originLocationId,
    };

    const json = await adminGraphQL(session, mutation, variables);

    const apiErrors = json.errors || [];
    const userErrors =
      json.data?.inventoryActivate?.userErrors || [];

    const errorMsg =
      apiErrors[0]?.message || userErrors[0]?.message || "";

    if (errorMsg && !/already/i.test(errorMsg)) {
      throw new Error(
        `Falha ao ativar item no CD (${item.inventoryItemId}): ${errorMsg}`
      );
    }
  }
}

/**
 * Procura uma transferência DRAFT consolidada CD → Loja com prefixo AUTO-REP:
 */
export async function findConsolidatedDraftTransfer(
  session,
  originLocationId,
  destLocationId
) {
  const query = `
    query {
      inventoryTransfers(first: 50, reverse: true) {
        nodes {
          id
          status
          referenceName
          origin {
            location { id }
          }
          destination {
            location { id }
          }
        }
      }
    }
  `;

  const json = await adminGraphQL(session, query);
  const transfers = json.data?.inventoryTransfers?.nodes || [];

  const transfer =
    transfers.find((t) => {
      const isDraft = t.status === "DRAFT";
      const sameOrigin = t.origin?.location?.id === originLocationId;
      const sameDest = t.destination?.location?.id === destLocationId;
      const hasPrefix =
        (t.referenceName || "").startsWith(DRAFT_REFERENCE_PREFIX);
      return isDraft && sameOrigin && sameDest && hasPrefix;
    }) || null;

  return transfer;
}

/**
 * Cria uma nova transferência DRAFT consolidada CD → Loja.
 */
export async function createConsolidatedDraftTransfer(
  session,
  originLocationId,
  destLocationId
) {
  const mutation = `
    mutation CreateDraft($input: InventoryTransferCreateInput!) {
      inventoryTransferCreate(input: $input) {
        inventoryTransfer {
          id
          name
          status
          referenceName
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const variables = {
    input: {
      originLocationId,
      destinationLocationId: destLocationId,
      referenceName: `${DRAFT_REFERENCE_PREFIX}${destLocationId.split("/").pop()}`,
      note: "Reposição automática (consolidada)",
    },
  };

  const json = await adminGraphQL(session, mutation, variables);
  const apiErrors = json.errors || [];
  const payload = json.data?.inventoryTransferCreate;
  const userErrors = payload?.userErrors || [];

  const errorMsg = apiErrors[0]?.message || userErrors[0]?.message;

  if (errorMsg) {
    throw new Error("Falha ao criar draft de transferência: " + errorMsg);
  }

  return payload.inventoryTransfer;
}

/**
 * Ajusta os itens da transferência para refletir as quantidades desejadas.
 * `itemsByInventoryItemId` é um mapa { inventoryItemId: quantity }.
 */
export async function updateDraftTransferLineItems(
  session,
  transferId,
  itemsByInventoryItemId
) {
  const lineItems = Object.entries(itemsByInventoryItemId).map(
    ([inventoryItemId, quantity]) => ({
      inventoryItemId,
      quantity,
    })
  );

  const mutation = `
    mutation SetItems($input: InventoryTransferSetItemsInput!) {
      inventoryTransferSetItems(input: $input) {
        inventoryTransfer {
          id
          lineItems(first: 250) {
            nodes {
              inventoryItem { id }
              totalQuantity
            }
          }
        }
        updatedLineItems {
          inventoryItemId
          newQuantity
          deltaQuantity
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const json = await adminGraphQL(session, mutation, {
    input: { id: transferId, lineItems },
  });

  const apiErrors = json.errors || [];
  const payload = json.data?.inventoryTransferSetItems;
  const userErrors = payload?.userErrors || [];

  const errorMsg = apiErrors[0]?.message || userErrors[0]?.message;

  if (errorMsg) {
    throw new Error("Falha ao ajustar itens da transferência: " + errorMsg);
  }

  return payload.inventoryTransfer;
}
