import { BladeApiError, BladeClient } from '@blade-hq/agent-client';
import type { Config } from './config.js';
import type { OAuthPatProvider } from './oauth-pat.js';

export interface TeamSummary {
  id: string;
  name: string;
  note: string;
  orgId: string;
  ownerUserId: string;
  myRole: string;
  memberCount: number;
  createdAt: string;
}

export interface TeamMember {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  teamRole: string;
  joinedAt: string | null;
}

interface RawTeam {
  id?: string;
  name?: string;
  note?: string;
  org_id?: string;
  owner_user_id?: string;
  my_role?: string;
  member_count?: number;
  created_at?: string;
}

interface RawMember {
  id?: string;
  username?: string;
  display_name?: string | null;
  avatar_url?: string | null;
  team_role?: string;
  joined_at?: string;
}

/** blade-oauth 的团队接口；凭据是单独取得的 OAuth PAT，不保存别人的任何令牌。 */
export class TeamsDirectory {
  constructor(
    private readonly config: Config,
    private readonly pats: OAuthPatProvider,
  ) {}

  private client(token: string) {
    if (!token) throw new Error('登录已过期，请重新登录');
    return new BladeClient({ baseUrl: this.config.oauthUrl.replace(/\/$/, ''), token, tokenStorage: 'memory' });
  }

  async mine(memberId: string): Promise<{ teams: TeamSummary[]; canCreate: boolean }> {
    const data = await this.call<{ items?: RawTeam[] }>(memberId, 'GET', '/api/v1/me/teams');
    return {
      teams: (data.items ?? []).map(team => this.team(team)),
      canCreate: true,
    };
  }

  async roster(memberId: string): Promise<{ teams: TeamSummary[]; byUser: Record<string, { id: string; name: string; role: string }[]> }> {
    const { teams } = await this.mine(memberId);
    const byUser: Record<string, { id: string; name: string; role: string }[]> = {};
    for (const team of teams) {
      try {
        const result = await this.members(memberId, team.id);
        for (const member of result.members) {
          (byUser[member.id] ??= []).push({ id: team.id, name: team.name, role: member.teamRole });
        }
      } catch { /* 单个团队读不到时不阻塞花名册 */ }
    }
    return { teams, byUser };
  }

  async members(memberId: string, teamId: string): Promise<{ teamId: string; teamName: string; members: TeamMember[] }> {
    const data = await this.call<{ team_id?: string; team_name?: string; items?: RawMember[] }>(memberId, 'GET', `/api/v1/me/teams/${encodeURIComponent(teamId)}/members`);
    return {
      teamId: data.team_id ?? teamId,
      teamName: data.team_name ?? '',
      members: (data.items ?? []).map(member => ({
        id: member.id ?? '',
        username: member.username ?? member.id ?? '',
        displayName: member.display_name || member.username || member.id || '',
        avatarUrl: member.avatar_url || null,
        teamRole: member.team_role ?? 'member',
        joinedAt: member.joined_at ?? null,
      })),
    };
  }

  async create(memberId: string, input: { name: string; note?: string }): Promise<TeamSummary> {
    const data = await this.call<RawTeam>(memberId, 'POST', '/api/v1/me/teams', { name: input.name.trim(), note: input.note?.trim() ?? '' });
    return this.team(data);
  }

  async addMember(memberId: string, teamId: string, userId: string): Promise<void> {
    await this.call<{ ok?: boolean }>(memberId, 'POST', `/api/v1/me/teams/${encodeURIComponent(teamId)}/members`, { user_id: userId });
  }

  async removeMember(memberId: string, teamId: string, userId: string): Promise<void> {
    await this.call<{ ok?: boolean }>(memberId, 'DELETE', `/api/v1/me/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`);
  }

  async remove(memberId: string, teamId: string): Promise<void> {
    await this.call<{ ok?: boolean }>(memberId, 'DELETE', `/api/v1/me/teams/${encodeURIComponent(teamId)}`);
  }

  private async call<T>(memberId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
    try {
      return await this.send<T>(await this.pats.token(memberId), method, path, body);
    } catch (error) {
      // OAuth 拒绝这把 OAuth PAT 时换一把再试一次；缓存可能已经过期或被撤销。
      if (!(error instanceof BladeApiError) || error.status !== 401) throw this.mapError(error);
      try {
        return await this.send<T>(await this.pats.token(memberId, true), method, path, body);
      } catch (retryError) {
        throw this.mapError(retryError);
      }
    }
  }

  private async send<T>(token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<T> {
    return await this.client(token).json<T>(method, path, body);
  }

  private mapError(error: unknown): unknown {
    if (!(error instanceof BladeApiError)) return error;
    if (error.status === 401) return new Error('团队服务暂时不可用：登录凭据没有被接受，请稍后重试');
    if (error.status === 403) return new Error('你不是这个团队的管理员');
    if (error.status === 404) return new Error('团队不存在或已经删除');
    return new Error(`团队服务暂时不可用（${error.status}）`);
  }

  private team(raw: RawTeam): TeamSummary {
    return {
      id: raw.id ?? '',
      name: raw.name ?? '未命名团队',
      note: raw.note ?? '',
      orgId: raw.org_id ?? '',
      ownerUserId: raw.owner_user_id ?? '',
      myRole: raw.my_role ?? 'member',
      memberCount: Number(raw.member_count ?? 0),
      createdAt: raw.created_at ?? '',
    };
  }
}
