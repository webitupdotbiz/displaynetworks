export interface IChannel {
  _id: string;
  name: string;
  displayName: string;
  owner: string;
  value: string;
  search: string;
  matchedRuleName?: string;
  tags: string[];
  notes: string;
  createdAt: string;
  updatedAt: string;
}
