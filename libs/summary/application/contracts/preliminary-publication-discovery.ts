export type PreliminaryPublicationDiscoveryScope = Readonly<{ tenantId: string; workspaceId: string }>;

/** Internal candidate identifiers only. At most 21 active interests are read so
 * the caller can refuse workspaces beyond the supported 20-interest bound. */
export interface PreliminaryPublicationDiscoveryCandidates {
  read(scope: PreliminaryPublicationDiscoveryScope): Promise<
    | Readonly<{ status: "available"; interestIds: readonly string[] }>
    | Readonly<{ status: "unavailable" }>
  >;
}

/** Address only; the addressed day reader must revalidate current access. */
export type PreliminaryPublicationAddress = Readonly<{
  interestId: string;
  publicationId: string;
  localDay: string;
  timezone: string;
  digest: string;
}>;
