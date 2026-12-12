export interface UserType {
    _id?: string | undefined;
    email: string;
    role: string;
    resetPasswordToken?: string; 
    resetPasswordExpires?: number;
    active: boolean;
    search: string,
    tags: string[],
    notes: string,
    updatedAt: string,
  }

  export interface UserPayloadType {
    email: string;
    search: string,
    tags: string[],
    notes: string,
  }
  