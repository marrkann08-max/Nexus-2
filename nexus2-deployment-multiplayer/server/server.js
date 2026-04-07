const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    // Set CLIENT_ORIGIN in Railway env vars after deploying to itch.io
    // e.g. CLIENT_ORIGIN=https://your-game.itch.io
    origin: process.env.CLIENT_ORIGIN || "*",
    methods: ["GET", "POST"]
  },
  pingTimeout: 60000,
  pingInterval: 2500
});

// Game Constants
const TICK_RATE = 60;
const MAP_WIDTH = 2400;
const MAP_HEIGHT = 1600;
const POWERUP_SPAWN_RATE = 8000; // ms
const MAX_PLAYERS_PER_ROOM = 8;

// Game State
const rooms = new Map();
const globalStats = new Map(); // Persistent player stats

class Room {
  constructor(id, isPrivate = false, maxPlayers = 4, gameMode = 'ffa') {
    this.id = id;
    this.isPrivate = isPrivate;
    this.maxPlayers = maxPlayers;
    this.gameMode = gameMode; // 'ffa', '1v1', '2v2'
    this.players = new Map();
    this.state = 'lobby'; // lobby, countdown, playing, ended
    this.countdown = 5;
    this.gameTime = 0;
    this.matchDuration = 300; // 5 minutes
    this.bullets = [];
    this.powerups = [];
    this.particles = [];
    this.hazards = this.generateHazards();
    this.leaderboard = [];
    this.events = []; // Kill feed
    this.spectators = new Set();

    // Arena configuration
    this.arenaType = Math.random() > 0.5 ? 'cyber' : 'neon';
  }

  generateHazards() {
    return [
      { type: 'laser', x: 800, y: 400, w: 400, h: 20, active: true, timer: 0, interval: 3000 },
      { type: 'slow', x: 1200, y: 800, r: 200, active: true },
      { type: 'moving', x: 600, y: 1200, w: 200, h: 40, dx: 2, minX: 400, maxX: 1000 }
    ];
  }

  addPlayer(socket, playerData) {
    if (this.players.size >= this.maxPlayers) return false;

    const spawn = this.getSpawnPoint();
    const player = {
      id: socket.id,
      socket: socket,
      name: playerData.name || `Player ${this.players.size + 1}`,
      avatar: playerData.avatar || { color: '#00f5ff', skin: 'default' },
      x: spawn.x,
      y: spawn.y,
      vx: 0,
      vy: 0,
      angle: 0,
      hp: 100,
      maxHp: 100,
      score: 0,
      kills: 0,
      deaths: 0,
      assists: 0,
      combo: 0,
      maxCombo: 0,
      powerups: { shield: 0, rapid: 0, speed: 0, damage: 0 },
      cooldowns: { dash: 0, shield: 0, rapid: 0 },
      team: this.assignTeam(),
      lastShot: 0,
      input: { up: false, down: false, left: false, right: false, shoot: false, angle: 0 },
      ping: 0,
      connected: true
    };

    this.players.set(socket.id, player);
    this.broadcast('playerJoined', { id: socket.id, name: player.name, team: player.team });
    return true;
  }

  assignTeam() {
    if (this.gameMode === 'ffa') return null;
    if (this.gameMode === '1v1') return this.players.size < 1 ? 'A' : 'B';
    if (this.gameMode === '2v2') {
      const teamA = Array.from(this.players.values()).filter(p => p.team === 'A').length;
      const teamB = Array.from(this.players.values()).filter(p => p.team === 'B').length;
      return teamA <= teamB ? 'A' : 'B';
    }
    return null;
  }

  getSpawnPoint() {
    const margin = 100;
    return {
      x: margin + Math.random() * (MAP_WIDTH - margin * 2),
      y: margin + Math.random() * (MAP_HEIGHT - margin * 2)
    };
  }

  removePlayer(id) {
    const player = this.players.get(id);
    if (player) {
      this.players.delete(id);
      this.broadcast('playerLeft', { id, name: player.name });
      if (this.players.size === 0 && this.state !== 'lobby') {
        this.endMatch();
      }
    }
  }

  startCountdown() {
    if (this.state !== 'lobby' || this.players.size < (this.gameMode === '1v1' ? 2 : 1)) return;
    this.state = 'countdown';
    this.countdown = 5;

    const interval = setInterval(() => {
      this.countdown--;
      this.broadcast('countdown', { time: this.countdown });
      if (this.countdown <= 0) {
        clearInterval(interval);
        this.startMatch();
      }
    }, 1000);
  }

  startMatch() {
    this.state = 'playing';
    this.gameTime = this.matchDuration;
    this.broadcast('matchStart', {
      mode: this.gameMode,
      duration: this.matchDuration,
      map: this.arenaType,
      hazards: this.hazards
    });

    // Start game timer
    this.timerInterval = setInterval(() => {
      this.gameTime--;
      if (this.gameTime <= 0) this.endMatch();
    }, 1000);

    // Start powerup spawning
    this.powerupInterval = setInterval(() => this.spawnPowerup(), POWERUP_SPAWN_RATE);
  }

  spawnPowerup() {
    const types = ['shield', 'rapid', 'speed', 'damage', 'health'];
    const type = types[Math.floor(Math.random() * types.length)];
    const x = 200 + Math.random() * (MAP_WIDTH - 400);
    const y = 200 + Math.random() * (MAP_HEIGHT - 400);
    this.powerups.push({ id: Date.now() + Math.random(), type, x, y, active: true, spawnTime: Date.now() });
  }

  update(deltaTime) {
    if (this.state !== 'playing') return;

    const now = Date.now();

    // Update players
    this.players.forEach(player => {
      this.updatePlayer(player, deltaTime, now);
    });

    // Update bullets
    this.updateBullets(deltaTime);

    // Update hazards
    this.updateHazards(deltaTime);

    // Update powerups (despawn old ones)
    this.powerups = this.powerups.filter(p => now - p.spawnTime < 15000);

    // Check win conditions
    if (this.gameMode === '1v1') {
      const alive = Array.from(this.players.values()).filter(p => p.hp > 0);
      if (alive.length === 1 && this.players.size > 1) {
        this.endMatch(alive[0]);
      }
    }
  }

  updatePlayer(player, dt, now) {
    if (player.hp <= 0) return;

    const speed = player.powerups.speed > now ? 350 : 250;
    const accel = 2000;
    const friction = 0.85;

    if (player.input.up) player.vy -= accel * dt;
    if (player.input.down) player.vy += accel * dt;
    if (player.input.left) player.vx -= accel * dt;
    if (player.input.right) player.vx += accel * dt;

    player.vx *= friction;
    player.vy *= friction;

    const vel = Math.hypot(player.vx, player.vy);
    if (vel > speed) {
      player.vx = (player.vx / vel) * speed;
      player.vy = (player.vy / vel) * speed;
    }

    player.x += player.vx * dt;
    player.y += player.vy * dt;

    player.x = Math.max(20, Math.min(MAP_WIDTH - 20, player.x));
    player.y = Math.max(20, Math.min(MAP_HEIGHT - 20, player.y));

    if (player.input.shoot) {
      player.angle = player.input.angle;
    }

    if (player.input.shoot && now - player.lastShot > (player.powerups.rapid > now ? 80 : 200)) {
      player.lastShot = now;
      const damage = player.powerups.damage > now ? 25 : 15;
      this.bullets.push({
        id: Math.random().toString(36),
        owner: player.id,
        team: player.team,
        x: player.x + Math.cos(player.angle) * 30,
        y: player.y + Math.sin(player.angle) * 30,
        vx: Math.cos(player.angle) * 800,
        vy: Math.sin(player.angle) * 800,
        damage,
        spawnTime: now,
        color: player.avatar.color
      });
    }

    this.hazards.forEach(hazard => {
      if (hazard.type === 'slow' && hazard.active) {
        const dist = Math.hypot(player.x - hazard.x, player.y - hazard.y);
        if (dist < hazard.r) {
          player.vx *= 0.5;
          player.vy *= 0.5;
        }
      } else if (hazard.type === 'laser' && hazard.active) {
        if (player.x > hazard.x && player.x < hazard.x + hazard.w &&
            player.y > hazard.y && player.y < hazard.y + hazard.h) {
          this.damagePlayer(player, 30, 'hazard', null);
        }
      }
    });

    this.powerups.forEach(p => {
      if (!p.active) return;
      const dist = Math.hypot(player.x - p.x, player.y - p.y);
      if (dist < 30) {
        p.active = false;
        this.applyPowerup(player, p.type);
        this.broadcast('powerupCollected', { player: player.id, type: p.type, x: p.x, y: p.y });
      }
    });

    for (let key in player.cooldowns) {
      if (player.cooldowns[key] > 0) player.cooldowns[key] -= dt;
    }

    for (let key in player.powerups) {
      if (player.powerups[key] > 0 && player.powerups[key] <= now) {
        player.powerups[key] = 0;
      }
    }
  }

  applyPowerup(player, type) {
    const now = Date.now();
    switch(type) {
      case 'health': player.hp = Math.min(player.maxHp, player.hp + 50); break;
      case 'shield': player.powerups.shield = now + 5000; break;
      case 'rapid': player.powerups.rapid = now + 4000; break;
      case 'speed': player.powerups.speed = now + 5000; break;
      case 'damage': player.powerups.damage = now + 4000; break;
    }
  }

  updateBullets(dt) {
    const now = Date.now();
    this.bullets = this.bullets.filter(b => now - b.spawnTime < 3000);

    this.bullets.forEach(b => {
      b.x += b.vx * dt;
      b.y += b.vy * dt;

      if (b.x < 0 || b.x > MAP_WIDTH || b.y < 0 || b.y > MAP_HEIGHT) {
        b.dead = true;
        return;
      }

      this.players.forEach(target => {
        if (target.id === b.owner || target.hp <= 0) return;
        if (this.gameMode === '2v2' && target.team === b.team) return;

        const dist = Math.hypot(b.x - target.x, b.y - target.y);
        if (dist < 25) {
          this.damagePlayer(target, b.damage, 'bullet', this.players.get(b.owner));
          b.dead = true;
        }
      });
    });

    this.bullets = this.bullets.filter(b => !b.dead);
  }

  updateHazards(dt) {
    this.hazards.forEach(h => {
      if (h.type === 'laser') {
        h.timer += dt * 1000;
        if (h.timer > h.interval) {
          h.active = !h.active;
          h.timer = 0;
          this.broadcast('hazardToggle', { type: h.type, x: h.x, y: h.y, active: h.active });
        }
      } else if (h.type === 'moving') {
        h.x += h.dx * dt * 60;
        if (h.x > h.maxX || h.x < h.minX) h.dx *= -1;
      }
    });
  }

  damagePlayer(target, amount, source, attacker) {
    if (target.powerups.shield > Date.now()) {
      this.broadcast('shieldHit', { x: target.x, y: target.y });
      return;
    }

    target.hp -= amount;

    if (target.hp <= 0 && attacker) {
      attacker.kills++;
      attacker.score += 100 * attacker.combo;
      attacker.combo++;
      if (attacker.combo > attacker.maxCombo) attacker.maxCombo = attacker.combo;

      target.deaths++;
      target.combo = 0;

      this.events.unshift({
        type: 'kill',
        killer: attacker.name,
        victim: target.name,
        time: Date.now()
      });

      if (this.events.length > 10) this.events.pop();

      this.broadcast('kill', { killer: attacker.id, victim: target.id, method: source });

      setTimeout(() => this.respawnPlayer(target), 3000);
    }

    this.broadcast('damage', { target: target.id, hp: target.hp, amount, x: target.x, y: target.y });
  }

  respawnPlayer(player) {
    if (this.state !== 'playing') return;
    const spawn = this.getSpawnPoint();
    player.x = spawn.x;
    player.y = spawn.y;
    player.hp = player.maxHp;
    player.vx = 0;
    player.vy = 0;
    this.broadcast('respawn', { id: player.id, x: spawn.x, y: spawn.y });
  }

  endMatch(winner = null) {
    if (this.state === 'ended') return;
    this.state = 'ended';

    clearInterval(this.timerInterval);
    clearInterval(this.powerupInterval);

    const results = Array.from(this.players.values()).map(p => ({
      id: p.id,
      name: p.name,
      kills: p.kills,
      deaths: p.deaths,
      assists: p.assists,
      score: p.score,
      maxCombo: p.maxCombo,
      team: p.team
    })).sort((a, b) => b.score - a.score);

    results.forEach(r => {
      const stats = globalStats.get(r.id) || { games: 0, wins: 0, kills: 0, deaths: 0 };
      stats.games++;
      stats.kills += r.kills;
      stats.deaths += r.deaths;
      if (results[0].id === r.id) stats.wins++;
      globalStats.set(r.id, stats);
    });

    this.broadcast('matchEnd', { winner, results, stats: Object.fromEntries(globalStats) });
  }

  broadcast(event, data) {
    io.to(this.id).emit(event, data);
  }

  getSnapshot() {
    return {
      state: this.state,
      time: this.gameTime,
      players: Array.from(this.players.values()).map(p => ({
        id: p.id,
        x: p.x,
        y: p.y,
        angle: p.angle,
        hp: p.hp,
        maxHp: p.maxHp,
        score: p.score,
        combo: p.combo,
        powerups: p.powerups,
        team: p.team,
        name: p.name,
        avatar: p.avatar
      })),
      bullets: this.bullets,
      powerups: this.powerups.filter(p => p.active),
      hazards: this.hazards,
      events: this.events
    };
  }
}

// Socket handling
io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);

  socket.on('createRoom', (data, callback) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const room = new Room(roomId, data.isPrivate, data.maxPlayers, data.gameMode);
    rooms.set(roomId, room);

    if (room.addPlayer(socket, data.player)) {
      socket.join(roomId);
      socket.roomId = roomId;
      callback({ success: true, roomId, code: roomId });
    } else {
      callback({ success: false, error: 'Failed to create room' });
    }
  });

  socket.on('joinRoom', (data, callback) => {
    const room = rooms.get(data.roomId.toUpperCase());
    if (!room) return callback({ success: false, error: 'Room not found' });
    if (room.state !== 'lobby') return callback({ success: false, error: 'Match already in progress' });

    if (room.addPlayer(socket, data.player)) {
      socket.join(data.roomId);
      socket.roomId = data.roomId;
      callback({ success: true, room: {
        id: room.id,
        players: Array.from(room.players.values()).map(p => ({ id: p.id, name: p.name, team: p.team })),
        mode: room.gameMode,
        host: Array.from(room.players.keys())[0]
      }});
    } else {
      callback({ success: false, error: 'Room full' });
    }
  });

  socket.on('input', (data) => {
    const room = rooms.get(socket.roomId);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (player) {
      player.input = { ...player.input, ...data };
      player.ping = data.ping || 0;
    }
  });

  socket.on('startGame', () => {
    const room = rooms.get(socket.roomId);
    if (room && Array.from(room.players.keys())[0] === socket.id) {
      room.startCountdown();
    }
  });

  socket.on('spectate', (roomId) => {
    const room = rooms.get(roomId);
    if (room) {
      socket.join(roomId);
      room.spectators.add(socket.id);
      socket.emit('spectateStart', room.getSnapshot());
    }
  });

  socket.on('emote', (emoteId) => {
    const room = rooms.get(socket.roomId);
    if (room) {
      room.broadcast('emote', { player: socket.id, emote: emoteId });
    }
  });

  socket.on('chat', (message) => {
    const room = rooms.get(socket.roomId);
    if (room) {
      const player = room.players.get(socket.id);
      room.broadcast('chat', { player: socket.id, name: player.name, message });
    }
  });

  socket.on('disconnect', () => {
    console.log('Client disconnected:', socket.id);
    const room = rooms.get(socket.roomId);
    if (room) {
      room.removePlayer(socket.id);
      if (room.players.size === 0) {
        setTimeout(() => {
          if (room.players.size === 0) rooms.delete(room.id);
        }, 60000);
      }
    }
  });
});

// Game loop
let lastTime = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min((now - lastTime) / 1000, 0.1);
  lastTime = now;

  rooms.forEach(room => {
    room.update(dt);
    if (room.state === 'playing') {
      io.to(room.id).emit('state', room.getSnapshot());
    }
  });
}, 1000 / TICK_RATE);

// Clean up empty rooms periodically
setInterval(() => {
  rooms.forEach((room, id) => {
    if (room.players.size === 0 && room.state === 'lobby') {
      rooms.delete(id);
    }
  });
}, 30000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Nexus 2 Server running on port ${PORT}`);
});
