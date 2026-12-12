export type RuleScheduleType = 'CLIENT_CLOCK' | 'GLOBAL_INSTANT';

export interface IRule {
  name: string;
  owner: string;
  overrideUrl: string;
  matchStrategy: 'ANY' | 'ALL';
  tags: string[];
  notes?: string;
  priority: number;
  isActive: boolean;
  search?: string;
  startTime?: string | null;
  endTime?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  daysOfWeek?: number[];
  scheduleType?: RuleScheduleType;
  timezone?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface IRuleDoc extends IRule {
  _id: string;
  createdAt: string;
  updatedAt: string;
}
