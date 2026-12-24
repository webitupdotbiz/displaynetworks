import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable } from 'rxjs';

import { UserPayloadType, UserType } from '../user';
import { AuthTokens } from './auth.service';

export interface UserData {
  count: number;
  users: UserType[];
}

@Injectable({ providedIn: 'root' })
export class UserService {
  private options = {
    headers: new HttpHeaders({ 'Content-Type': 'application/json', 'charset': 'UTF-8' })
  };

  private http = inject(HttpClient);

  private getAuthOptions() {
    const value = localStorage.getItem('token');
    const token = typeof value === 'string' ? value : '';
    return {
      headers: new HttpHeaders({
        'Content-Type': 'application/json',
        'charset': 'UTF-8',
        'x-access-token': token
      })
    };
  }

  getDropdownTags(id: string): Observable<{ tags: string[]; channels: string[] }> {
    return this.http.get<{ tags: string[]; channels: string[] }>(`/_api/user/${id}/tags/selector`, this.getAuthOptions());
  }

  login(credentials: Record<string, string>): Observable<AuthTokens> {
    return this.http.post<AuthTokens>('/_api/login', JSON.stringify(credentials), this.options);
  }

  refresh(refreshToken: string): Observable<AuthTokens> {
    return this.http.post<AuthTokens>('/_api/refresh', JSON.stringify({ refreshToken }), this.options);
  }

  getUsers(lastId: string | undefined, params?: { term?: string; scope?: 'members' }): Observable<UserData> {
    const options = this.getAuthOptions();
    const paramsObj = { headers: options.headers, params };
    if (lastId) return this.http.get<UserData>('/_api/users/' + lastId, paramsObj);
    return this.http.get<UserData>('/_api/users/', paramsObj);
  }

  countUsers(): Observable<number> {
    return this.http.get<number>('/_api/users/count', this.getAuthOptions());
  }

  addUser(user: UserPayloadType, scope?: 'members'): Observable<UserType> {
    const params = { data: user, origin: window.location.origin, ...(scope ? { scope } : {}) };
    return this.http.post<UserType>('/_api/user', params, this.getAuthOptions());
  }

  resendInvite(user: UserType): Observable<{ success: boolean; email: string }> {
    const params = { userId: user._id, origin: window.location.origin };
    return this.http.post<{ success: boolean; email: string }>('/_api/user/invite', params, this.getAuthOptions());
  }

  getUser(user: { id?: string; _id?: string }): Observable<UserType> {
    const userId = user._id ?? user.id;
    if (!userId) throw new Error('No user id available');
    return this.http.get<UserType>(`/_api/user/${userId}`, this.getAuthOptions());
  }

  editUser(user: UserType): Observable<{ message: string }> {
    return this.http.put<{ message: string }>(`/_api/user/${user._id}`, JSON.stringify(user), this.getAuthOptions());
  }

  deleteUser(user: UserType): Observable<{ message: string }> {
    return this.http.delete<{ message: string }>(`/_api/user/${user._id}`, this.getAuthOptions());
  }

  initiateReset(email: string): Observable<Record<string, never>> {
    const params = { email: email, origin: window.location.origin };
    return this.http.post<Record<string, never>>('/_api/user/reset', params, this.options);
  }

  verifyReset(token: string): Observable<UserType> {
    return this.http.get<UserType>('/_api/reset/' + token, this.options);
  }

  submitResetPassword(token: string, params: { password: string; origin?: string }): Observable<UserType> {
    return this.http.post<UserType>('/_api/reset/' + token, params, this.options);
  }
}