import { randomBytes } from 'node:crypto';

type VerifiedStaff = { qqId: string; groupIds: string[] };
type Challenge = {
  session: string;
  code: string;
  expiresAt: number;
  resolveGroups: (qqId: string) => string[];
  approved?: VerifiedStaff;
};
const duration = 5 * 60_000;
const capacity = 256;

/** A code can only elevate the already-authenticated browser session that issued it. */
export class StaffQqVerification {
  private readonly byCode = new Map<string, Challenge>();
  private readonly bySession = new Map<string, Challenge>();

  public constructor(private readonly now = Date.now) {}

  private remove(challenge: Challenge): void {
    this.byCode.delete(challenge.code);
    this.bySession.delete(challenge.session);
  }

  public start(session: string, resolveGroups: (qqId: string) => string[]) {
    const now = this.now();
    for (const challenge of this.byCode.values())
      if (challenge.expiresAt <= now) this.remove(challenge);
    let challenge = this.bySession.get(session);
    if (!challenge) {
      if (this.bySession.size >= capacity) return;
      let code: string;
      do code = randomBytes(6).toString('hex').toUpperCase();
      while (this.byCode.has(code));
      challenge = { session, code, expiresAt: now + duration, resolveGroups };
      this.byCode.set(code, challenge);
      this.bySession.set(session, challenge);
    }
    return { command: '看板验证 ' + challenge.code, expiresAt: challenge.expiresAt };
  }

  public handlePrivateCommand(qqId: string, text: string): boolean {
    const code = text.trim().match(/^看板验证\s+([0-9a-f]{12})$/iu)?.[1]?.toUpperCase();
    if (!code) return false;
    const challenge = this.byCode.get(code);
    if (!challenge || challenge.approved) return true;
    if (challenge.expiresAt <= this.now()) {
      this.remove(challenge);
      return true;
    }
    const groupIds = [...new Set(challenge.resolveGroups(qqId))];
    if (groupIds.length) challenge.approved = { qqId, groupIds };
    return true;
  }

  public finish(session: string): { state: 'expired' | 'pending' } | { state: 'verified'; staff: VerifiedStaff } {
    const challenge = this.bySession.get(session);
    if (!challenge) return { state: 'expired' };
    if (challenge.expiresAt <= this.now()) {
      this.remove(challenge);
      return { state: 'expired' };
    }
    if (!challenge.approved) return { state: 'pending' };
    const staff = challenge.approved;
    this.remove(challenge);
    return { state: 'verified', staff };
  }

  public cancel(session: string): void {
    const challenge = this.bySession.get(session);
    if (challenge) this.remove(challenge);
  }
}
