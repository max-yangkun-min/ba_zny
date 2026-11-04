export interface ExternalConfirmation {
  id: string;
  workbenchId: string;
  workbenchName: string;
  itemId: string;
  itemTitle: string;
  chainId: string;
  nodeId: string;
  actor: string;
  role: string;
  status: 'pending' | 'confirmed' | 'revoked';
  createdAt: string;
  confirmedAt: string | null;
  confirmedVia: 'manual' | 'link' | null;
}
