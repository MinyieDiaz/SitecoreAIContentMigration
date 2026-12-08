import type { ClientSDK } from "@sitecore-marketplace-sdk/client";
import * as clientTransfer from "@/lib/sitecore/clientTransfer";
import type { ChunkSetProgress, SelectedItem, SourceTransfer } from "@/lib/types";

// The source half every job that reads from a SitecoreAI source starts with --
// the wizard's transfer job and Packages' generate job both create and prepare
// their source transfers through this. See SourceTransfer in types.ts for why
// a selection is split by media library membership.
export interface SourceTransferJob {
  items: SelectedItem[];
  sourceTransfers?: SourceTransfer[];
  preparingSince?: number;
  chunkSets?: ChunkSetProgress[];
}

interface MediaGroup {
  isMedia: boolean;
  items: SelectedItem[];
}

// At most two groups, ordered by which kind appears first in the selection.
// Deterministic, so the step functions below can recompute it on every call
// and line it up with job.sourceTransfers by index.
export function groupItemsByMedia(items: SelectedItem[]): MediaGroup[] {
  const groups: MediaGroup[] = [];
  for (const item of items) {
    const isMedia = clientTransfer.isMediaItemPath(item.path);
    const group = groups.find((candidate) => candidate.isMedia === isMedia);
    if (group) group.items.push(item);
    else groups.push({ isMedia, items: [item] });
  }
  return groups;
}

// One "pending" step: creates the next group's source transfer. Returns true
// once every group has one, with the preparing clock started.
export async function stepCreateSourceTransfers(
  client: ClientSDK,
  sourceContextId: string,
  job: SourceTransferJob
): Promise<boolean> {
  const groups = groupItemsByMedia(job.items);
  const created = job.sourceTransfers ?? [];
  const group = groups[created.length];

  if (group) {
    const transferId = crypto.randomUUID();
    await clientTransfer.createTransfer(client, sourceContextId, {
      transferId,
      dataTrees: group.items.map((item) => ({
        itemPath: item.path,
        scope: item.scope,
        mergeStrategy: item.mergeStrategy,
      })),
    });
    job.sourceTransfers = [...created, { transferId, isMedia: group.isMedia, prepared: false }];
  }

  if ((job.sourceTransfers?.length ?? 0) < groups.length) return false;
  job.preparingSince = Date.now();
  return true;
}

// One "preparing" step: polls the next not-yet-prepared source transfer once,
// appending its chunk sets when it's Completed. Transfers are created up front,
// so the source builds them in parallel even though they're polled in turn.
// Returns true once every transfer is prepared.
export async function stepPrepareSourceTransfers(
  client: ClientSDK,
  sourceContextId: string,
  job: SourceTransferJob
): Promise<boolean> {
  const transfers = job.sourceTransfers;
  if (!transfers?.length) throw new Error("Missing source transfer ID");

  const index = transfers.findIndex((transfer) => !transfer.prepared);
  if (index === -1) return true;
  const transfer = transfers[index];

  const chunkSets = await clientTransfer.pollPreparedChunkSets(
    client,
    sourceContextId,
    transfer.transferId,
    transfer.isMedia,
    job.preparingSince ?? Date.now()
  );
  if (!chunkSets) return false;

  job.sourceTransfers = transfers.map((candidate, candidateIndex) =>
    candidateIndex === index ? { ...candidate, prepared: true } : candidate
  );
  job.chunkSets = [...(job.chunkSets ?? []), ...chunkSets];
  return job.sourceTransfers.every((candidate) => candidate.prepared);
}

export async function deleteSourceTransfers(
  client: ClientSDK,
  sourceContextId: string,
  transfers: SourceTransfer[] | undefined
): Promise<void> {
  for (const transfer of transfers ?? []) {
    await clientTransfer.deleteTransfer(client, sourceContextId, transfer.transferId);
  }
}
