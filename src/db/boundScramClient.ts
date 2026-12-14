import { Client, type ClientConfig } from 'pg';
import { TLSSocket } from 'node:tls';

const plus = 'SCRAM-SHA-256-PLUS';

// pg 8.22.0 exposes an offer preference, but no public mandatory-mechanism option.
// Delegate the proof and server-signature verification to the pinned driver.
// Never allow Pool.connect to receive a client until that verification succeeds.
interface PgAuthentication {
  saslSession?: { mechanism: string; message: string } | null;
  _handleAuthSASL(message: { mechanisms: string[] }): void;
  _handleAuthSASLFinal(message: { data: string }): void;
  _handleReadyForQuery(message: unknown): void;
}
const PinnedClient = Client as unknown as new (config?: ClientConfig) => Client & PgAuthentication;

export class BoundScramClient extends PinnedClient {
  private authentication: 'new' | 'negotiating' | 'verified' | 'rejected' = 'new';

  private refuse(): void {
    this.authentication = 'rejected';
    this.connection.stream.destroy(new Error('Required SCRAM-SHA-256-PLUS authentication did not complete.'));
  }

  _handleAuthCleartextPassword(): void { this.refuse(); }
  _handleAuthMD5Password(): void { this.refuse(); }

  _handleAuthSASL(message: { mechanisms: string[] }): void {
    const socket = this.connection.stream;
    if (this.authentication !== 'new' || !(socket instanceof TLSSocket) ||
        !socket.authorized || !message.mechanisms.includes(plus)) return this.refuse();
    this.authentication = 'negotiating';
    super._handleAuthSASL({ ...message, mechanisms: [plus] });
  }

  _handleAuthSASLFinal(message: { data: string }): void {
    if (this.authentication !== 'negotiating' || this.saslSession?.mechanism !== plus ||
        this.saslSession.message !== 'SASLResponse') return this.refuse();
    super._handleAuthSASLFinal(message);
    // This driver clears its session only after it verifies the server signature.
    if (this.saslSession !== null) return this.refuse();
    this.authentication = 'verified';
  }

  _handleReadyForQuery(message: unknown): void {
    if (this.authentication !== 'verified') return this.refuse();
    super._handleReadyForQuery(message);
  }
}
