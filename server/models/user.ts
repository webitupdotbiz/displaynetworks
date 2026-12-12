export interface IUser {
  _id: string;
  email: string;
  password: string;
  role: string;
  resetPasswordToken?: string;
  resetPasswordExpires?: number;
  active: boolean;
  search: string;
  tags: string[];
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export type PublicUser = Omit<IUser, 'password'>;

export function publicUser(user: IUser): PublicUser {
  const { password: _password, ...result } = user;
  return result;
}
