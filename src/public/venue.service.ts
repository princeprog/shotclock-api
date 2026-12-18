import { requireDuty, roleForGame } from '../league/official-access';
import type { Transaction } from 'kysely';
import type { DB } from '../database/db';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { IsString, Matches } from 'class-validator';
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { DatabaseService } from '../database/database.service';
import { liveSnapshot } from '../league/live-snapshot';

const secret = () => randomBytes(32).toString('base64url');
const hash = (value:string) => createHash('sha256').update(value).digest('hex');
export class PairDto {
  @IsString() @Matches(/^[\w-]{43}$/) code!:string;
}

// Venue credentials authorize the scoreboard only, never rosters or the play history.
// Team totals only. Timekeepers' consoles use this too, so it never carries player data.
export function scoreboard(game: Awaited<ReturnType<typeof liveSnapshot>>) {
  const side = (t:typeof game.home) => ({name:t.name, score:t.score,teamFouls:t.teamFouls,inBonus:t.inBonus,timeouts:t.timeouts});
  return {gameId:game.gameId,version:game.version,status:game.status,leagueName:game.leagueName,seasonName:game.seasonName,
    period:game.period,format:game.format,finalScore:game.finalScore,home:side(game.home),away:side(game.away),
    timing:game.timing ? {...game.timing,operator:null}:null};
}

// Venue displays add each player by jersey number only: no names, and players marked as not playing are left out.
export function venueBoard(game: Awaited<ReturnType<typeof liveSnapshot>>) {
  const board = scoreboard(game);
  const players = (t:typeof game.home) => t.players.filter(p=>p.participation!=='dnp').map(p=>({jersey:p.jersey,points:p.points,fouls:p.fouls}));
  return {...board, home:{...board.home, players:players(game.home)}, away:{...board.away, players:players(game.away)}};
}

@Injectable()
export class VenueService {
  constructor(private readonly store:DatabaseService){}
  private get db(){return this.store.db;}
  private async authorizeDisplay(tx: Transaction<DB>, gameId: string, user: string, liveOnly = false) {
    const game = await tx.selectFrom('league.games as g').innerJoin('league.seasons as s','s.id','g.season_id')
      .innerJoin('league.leagues as l','l.id','s.league_id').innerJoin('league.organizations as o','o.id','l.organization_id')
      .select(roleForGame(user, true)).where('g.id','=',gameId).where('o.archived_at','is',null)
      .where('o.suspended_at','is',null).where('l.archived_at','is',null).where('s.archived_at','is',null)
      .$if(liveOnly,q=>q.where('g.status','=','live')).forUpdate('g').forShare('o').executeTakeFirst();
    if (!game) throw new NotFoundException();
    requireDuty(game.role, 'displays');
  }
  async create(gameId:string,user:string) {
    if(process.env.ENABLE_GAME_TIMING!=='true') throw new NotFoundException();
    const code=secret();
    return this.db.transaction().execute(async tx=>{
      await this.authorizeDisplay(tx, gameId, user, true);
      const active=await tx.selectFrom('league.venue_displays').select('id').where('game_id','=',gameId)
        .where('revoked_at','is',null).where('expires_at','>',new Date()).limit(20).execute();
      if(active.length>=20) throw new ConflictException('Revoke an unused display first.');
      const grant=await tx.insertInto('league.venue_displays').values({game_id:gameId,created_by:user,
        pairing_hash:hash(code),expires_at:new Date(Date.now()+10*60_000)}).returning(['id','expires_at as expiresAt']).executeTakeFirstOrThrow();
      return {...grant,code};
    });
  }
  list(id:string,user:string) {
    return this.db.transaction().execute(async tx=>{
      await this.authorizeDisplay(tx,id,user);
      return tx.selectFrom('league.venue_displays').select(['id','created_at as createdAt','expires_at as expiresAt',
        sql<boolean>`session_hash is not null`.as('paired')]).where('game_id','=',id).where('revoked_at','is',null)
        .where('expires_at','>',new Date()).orderBy('created_at','desc').execute();
    });
  }
  revoke(gameId:string,grantId:string,user:string) {
    return this.db.transaction().execute(async tx=>{
      await this.authorizeDisplay(tx,gameId,user);
      await tx.updateTable('league.venue_displays').set({revoked_at:new Date()}).where('id','=',grantId).where('game_id','=',gameId).execute();
      await sql`select pg_notify('game_live',${gameId})`.execute(tx);
      return {revoked:true};
    });
  }
  private async available(gameId:string) {
    const game=await this.db.selectFrom('league.game_live_states as ls').innerJoin('league.games as g','g.id','ls.game_id')
      .innerJoin('league.seasons as s','s.id','g.season_id').innerJoin('league.leagues as l','l.id','s.league_id')
      .innerJoin('league.organizations as o','o.id','l.organization_id')
      .select('ls.game_id').where('ls.game_id','=',gameId).where('s.archived_at','is',null)
      .where('l.archived_at','is',null).where('o.archived_at','is',null).where('o.suspended_at','is',null)
      .where(eb=>eb.or([eb('ls.finished_at','is',null),eb('ls.finished_at','>',new Date(Date.now()-60000))])).executeTakeFirst();
    if(!game) throw new NotFoundException();
  }
  async pair(id:string,code:string){
    await this.available(id);
    const token=secret();
    const row=await this.db.updateTable('league.venue_displays').set({session_hash:hash(token),pairing_hash:null,
      expires_at:new Date(Date.now()+12*3600000)}).where('game_id','=',id).where('revoked_at','is',null)
      .where('expires_at','>',new Date()).where('pairing_hash','=',hash(code)).returning('id').executeTakeFirst();
    if(!row) throw new NotFoundException();
    return {token};
  }
  async verify(id:string,header:string) {
    const token=header.match(/^Bearer ([\w-]{43})$/)?.[1];
    if(!token) throw new NotFoundException();
    const grant=await this.db.selectFrom('league.venue_displays').select('id').where('game_id','=',id)
      .where('revoked_at','is',null).where('expires_at','>',new Date()).where('session_hash','=',hash(token)).executeTakeFirst();
    if(!grant) throw new NotFoundException();
    await this.available(id);
    return grant.id;
  }
  async board(id:string){return venueBoard(await liveSnapshot(this.db,id,false));}
}
