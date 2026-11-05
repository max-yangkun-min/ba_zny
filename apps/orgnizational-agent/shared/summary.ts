export interface BlueprintSummary {
  id: string;
  name: string;
  position: string;
  version: number;
  members: number;
  status: '已发布' | '草稿';
  draftChanges: boolean;
  visibility: 'private' | 'team' | 'organization';
  autonomy: number;
  updatedAt: string;
  summary: string;
}
