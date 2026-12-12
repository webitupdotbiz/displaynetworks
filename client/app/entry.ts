export class Entry {
  _id?: string | undefined;
  name: string = '';
  displayName: string = ''
  owner: string | undefined;
  value: string = '';
  tags: string[] = [];
  notes: string = '';
  search?: string = '';
  updatedAt?: string = '';
}
