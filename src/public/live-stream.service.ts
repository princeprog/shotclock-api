import { operatorOffline } from '../league/clock-state';
import { HttpException, Injectable, Logger, type MessageEvent, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { Observable, Subject, concatMap } from 'rxjs';
import { DatabaseService } from '../database/database.service';
import { databaseSsl } from '../database/database-ssl';
import { gameVisibility, spectatorViews } from './player-publication';

type Views = Awaited<ReturnType<typeof spectatorViews>>;
const TOTAL_STREAMS = 2000;
const HEARTBEAT_MS = 5_000;
// How often viewers' games are checked for a silent clock operator or a missed notification.
const PRESENCE_MS = 2_000;
const CLOSE_AFTER_FINAL_MS = 60_000;
const COALESCE_MS = 75;

// Pushes live game updates to viewers. Live scoring notifies Postgres after each change, so every API instance
// hears it on one listening connection, reads the game once and sends it to that game's viewers.
@Injectable()
export class LiveStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiveStreamService.name);
  private client?: Client;
  private stopped = false;
  private retryMs = 1000;
  private readonly games = new Map<string, Subject<Views>>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly perClient = new Map<string, number>();
  private total = 0;
  constructor(private readonly database: DatabaseService, private readonly config: ConfigService) {}

  private health?: ReturnType<typeof setInterval>;
  private readonly lastState = new Map<string,string>();
  onModuleInit() {
    void this.listen();
    this.health=setInterval(()=>void this.checkGames(), PRESENCE_MS);
  }
  // Expiry, processing restrictions and a missed database notification do not
  // advance the scorer's version. Check eligibility even during a quiet game.
  private async checkGames() {
    const games = [...this.games.keys()];
    if (!games.length || this.stopped) return;
    try {
      const [rows, visibility] = await Promise.all([
        this.database.db.selectFrom('league.game_live_states')
          .select(['game_id', 'version', 'timing_mode', 'clock_device_id', 'clock_seen_at', 'clock_running_since', 'timeout_since'])
          .where('game_id', 'in', games).execute(),
        gameVisibility(this.database.db, games),
      ]);
      for (const s of rows) {
        const signature = s.version + ':' + operatorOffline(s) + ':' + visibility.get(s.game_id)?.signature;
        if (this.lastState.get(s.game_id) !== signature) this.changed(s.game_id);
      }
    } catch { this.logger.warn('Could not verify live game visibility'); }
  }
  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.health);
    for (const timer of this.pending.values()) clearTimeout(timer);
    await this.client?.end().catch(() => {});
  }

  private async listen() {
    if (this.stopped) return;
    const client = new Client({ host: this.config.getOrThrow<string>('DB_HOST'), port: Number(this.config.getOrThrow<string>('DB_PORT')), user: this.config.getOrThrow<string>('DB_USER'),
      password: this.config.getOrThrow<string>('DB_PASSWORD'), database: this.config.getOrThrow<string>('DB_NAME'), ssl: databaseSsl({ get: (key) => this.config.get<string>(key) }) });
    client.on('error', () => this.reconnect(client));
    client.on('notification', (message) => { if (message.channel === 'game_live' && message.payload) this.changed(message.payload); });
    try {
      await client.connect();
      await client.query('LISTEN game_live');
      // A short-lived application can close while the initial connection is still pending.
      if (this.stopped) { await client.end(); return; }
      this.client = client;
      this.retryMs = 1000;
    } catch {
      this.reconnect(client);
    }
  }
  private reconnect(client: Client) {
    if (this.client === client) this.client = undefined;
    void client.end().catch(() => {});
    if (this.stopped) return;
    this.logger.warn('Live game updates paused; reconnecting to PostgreSQL');
    setTimeout(() => void this.listen(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
  }
  // Changes to one game that arrive close together are read and sent once.
  private changed(gameId: string) {
    if (!this.games.has(gameId) || this.pending.has(gameId)) return;
    this.pending.set(gameId, setTimeout(() => { this.pending.delete(gameId); void this.publish(gameId); }, COALESCE_MS));
  }
  // Serialize broadcasts so an older read cannot restore withdrawn data at the same version.
  private readonly publishing = new Set<string>();
  private async publish(gameId: string) {
    const subject = this.games.get(gameId);
    if (!subject) return;
    if (this.publishing.has(gameId)) { this.changed(gameId); return; }
    this.publishing.add(gameId);
    try { subject.next(await spectatorViews(this.database.db, gameId)); }
    catch { this.logger.warn('Could not read live game'); }
    finally { this.publishing.delete(gameId); }
  }

  // Sends the game now and after every change, with a keep-alive, and closes a minute after the game is final.
  stream(id: string, clientKey: string, clientLimit: number, verify?: () => Promise<unknown>, project?: 'board' | ((snapshot: Views['game']) => object)): Observable<MessageEvent> {
    // PostgreSQL emits canonical lowercase UUIDs for notifications and presence checks.
    const gameId = id.toLowerCase();
    return new Observable<MessageEvent>((subscriber) => {
      const open = this.perClient.get(clientKey) ?? 0;
      if (this.total >= TOTAL_STREAMS || open >= clientLimit) { subscriber.error(new HttpException('Too many live connections', 429)); return; }
      this.total += 1;
      this.perClient.set(clientKey, open + 1);
      let subject = this.games.get(gameId);
      if (!subject) { subject = new Subject<Views>(); this.games.set(gameId, subject); }
      const updates = subject;
      let closeTimer: NodeJS.Timeout | undefined;
      let received = false;
      const send = ({ game, board, signature }: Views, initial = false) => {
        if (subscriber.closed) return;
        received = true;
        const state = game.version + ':' + !!game.timing?.operatorOffline + ':' + signature;
        // A new viewer's private read cannot acknowledge a change on behalf of
        // existing viewers. Queue a fresh broadcast if that read differs.
        const previous = this.lastState.get(gameId);
        if (!initial || previous === undefined) this.lastState.set(gameId, state);
        else if (previous !== state) this.changed(gameId);
        const data = project === 'board' ? board : project ? project(game) : game;
        subscriber.next({ type: 'snapshot', data });
        if (game.status === 'completed' && !closeTimer) closeTimer = setTimeout(() => subscriber.complete(), CLOSE_AFTER_FINAL_MS);
      };
      const subscription = updates.subscribe(send);
      const heartbeat = setInterval(() => subscriber.next({ type: 'ping', data: String(Date.now()) }), HEARTBEAT_MS);
      spectatorViews(this.database.db, gameId).then(views => {
        if (!received) send(views, true);
      }, (error: unknown) => subscriber.error(error));
      return () => {
        subscription.unsubscribe();
        clearInterval(heartbeat);
        clearTimeout(closeTimer);
        this.total -= 1;
        const remaining = (this.perClient.get(clientKey) ?? 1) - 1;
        if (remaining) this.perClient.set(clientKey, remaining); else this.perClient.delete(clientKey);
        if (!updates.observed){this.games.delete(gameId);this.lastState.delete(gameId);}
      };
    }).pipe(concatMap(async event=>{
      await verify?.();
      return event;
    }));
  }
}
