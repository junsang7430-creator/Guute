const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http);
const axios = require('axios');
const path = require('path');

const API_KEY = '85793B53CEE2AEE16926C2B2C88D4D69';

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

let rooms = {};

function broadcastRoomList() {
  const roomList = Object.keys(rooms).map(roomName => ({
    name: roomName,
    count: rooms[roomName].players.length,
    isPlaying: rooms[roomName].isPlaying
  }));
  io.emit('roomListUpdate', roomList);
}

function startRoomTimer(roomName) {
  const room = rooms[roomName];
  if (!room || !room.isPlaying) return;

  if (room.timerInterval) clearInterval(room.timerInterval);
  room.timeLeft = 10;

  room.timerInterval = setInterval(() => {
    room.timeLeft--;
    io.to(roomName).emit('timerUpdate', room.timeLeft);

    if (room.timeLeft <= 0) {
      clearInterval(room.timerInterval);
      
      const currentTurnId = room.players[room.turnIndex];
      if (room.playerData[currentTurnId]) {
        room.playerData[currentTurnId].lives--;
        io.to(roomName).emit('systemMessage', `⏰ 시간 초과! [${room.playerData[currentTurnId].name}]님의 목숨이 1개 감소했습니다.`);
      }

      // 승리자(게임오버) 체크
      if (checkGameOver(roomName)) return;

      // 다음 살아있는 사람으로 턴 넘기기
      moveToNextTurn(room);
      
      io.to(roomName).emit('gameStatus', {
        currentWord: room.currentWord,
        playersInfo: room.players.map(id => room.playerData[id]),
        currentPlayerTurn: room.players[room.turnIndex],
        isPlaying: room.isPlaying
      });

      startRoomTimer(roomName);
    }
  }, 1000);
}

// 다음 생존 플레이어로 턴 전환하는 함수
function moveToNextTurn(room) {
  let startTurn = room.turnIndex;
  do {
    room.turnIndex = (room.turnIndex + 1) % room.players.length;
  } while (room.playerData[room.players[room.turnIndex]].lives <= 0 && room.turnIndex !== startTurn);
}

// 게임 종료 조건 체크 함수
function checkGameOver(roomName) {
  const room = rooms[roomName];
  const survivors = room.players.filter(id => room.playerData[id].lives > 0);

  // 생존자가 1명 이하인 경우 (승리자 결정)
  if (survivors.length <= 1) {
    if (room.timerInterval) clearInterval(room.timerInterval);
    room.isPlaying = false;
    
    const winnerName = survivors.length === 1 ? room.playerData[survivors[0]].name : "없음";
    io.to(roomName).emit('gameFinished', winnerName);
    broadcastRoomList();
    return true;
  }
  return false;
}

io.on('connection', (socket) => {
  let currentRoom = null;
  broadcastRoomList();

  socket.on('joinRoom', (data) => {
    const roomName = data.roomName.trim();
    const userName = data.userName.trim() || "익명";
    if (!roomName) return;

    currentRoom = roomName;
    socket.join(currentRoom);

    if (!rooms[currentRoom]) {
      rooms[currentRoom] = {
        players: [],
        playerData: {},
        currentWord: "",
        turnIndex: 0,
        timeLeft: 10,
        timerInterval: null,
        isPlaying: false,
        hostId: socket.id // 첫 입장 유저를 방장으로 임명
      };
    }

    const room = rooms[currentRoom];
    
    if(room.isPlaying) {
      socket.emit('systemMessage', '❌ 이미 게임이 시작된 방입니다.');
      socket.leave(currentRoom);
      return;
    }

    room.players.push(socket.id);
    room.playerData[socket.id] = {
      id: socket.id,
      name: userName,
      lives: 2,
      isHost: (room.hostId === socket.id) // 방장 여부 기록
    };
    
    io.to(currentRoom).emit('gameStatus', {
      currentWord: room.currentWord,
      playersInfo: room.players.map(id => room.playerData[id]),
      currentPlayerTurn: room.players[room.turnIndex],
      isPlaying: room.isPlaying,
      hostId: room.hostId
    });

    broadcastRoomList();
  });

  // 방장이 게임 시작 버튼을 누름
  socket.on('startGame', () => {
    const room = rooms[currentRoom];
    if (!room || room.hostId !== socket.id) return; // 방장만 가능
    if (room.players.length < 2) {
      socket.emit('systemMessage', '❌ 최소 2명 이상의 플레이어가 있어야 시작할 수 있습니다!');
      return;
    }

    room.isPlaying = true;
    room.currentWord = "";
    room.turnIndex = 0;
    
    // 모든 플레이어 목숨 풀피 리셋
    room.players.forEach(id => { room.playerData[id].lives = 2; });

    io.to(currentRoom).emit('gameStatus', {
      currentWord: "👉 시작!",
      playersInfo: room.players.map(id => room.playerData[id]),
      currentPlayerTurn: room.players[room.turnIndex],
      isPlaying: room.isPlaying
    });

    startRoomTimer(currentRoom);
    broadcastRoomList();
  });

  socket.on('submitWord', async (userWord) => {
    if (!currentRoom || !rooms[currentRoom]) return;
    const room = rooms[currentRoom];

    if (!room.isPlaying) return;
    if (room.players[room.turnIndex] !== socket.id) return;

    if (userWord.length < 2) {
      socket.emit('systemMessage', '❌ 두 글자 이상의 단어만 가능합니다.');
      return;
    }

    if (room.currentWord !== "" && room.currentWord !== "👉 시작!") {
      const lastChar = room.currentWord.charAt(room.currentWord.length - 1);
      const firstChar = userWord.charAt(0);
      if (lastChar !== firstChar) {
        socket.emit('systemMessage', `❌ 틀렸습니다! '${lastChar}'로 시작하세요.`);
        return;
      }
    }

    const targetUrl = `https://opendict.korean.go.kr/api/search?key=${API_KEY}&q=${encodeURIComponent(userWord)}&part=word&pos=1&method=exact&req_type=json`;
    
    try {
      const response = await axios.get(targetUrl);
      if (response.data.channel.total > 0) {
        room.currentWord = userWord;
        
        moveToNextTurn(room);

        io.to(currentRoom).emit('wordApproved', {
          word: room.currentWord,
          playersInfo: room.players.map(id => room.playerData[id]),
          currentPlayerTurn: room.players[room.turnIndex]
        });

        startRoomTimer(currentRoom);
      } else {
        socket.emit('systemMessage', '❌ 사전에 없는 단어이거나 명사가 아닙니다!');
      }
    } catch (error) {
      socket.emit('systemMessage', '⚠️ 서버 오류가 발생했습니다.');
    }
  });

  // 로비로 수동 퇴장 처리
  socket.on('leaveRoom', () => {
    handleExit(socket);
  });

  socket.on('disconnect', () => {
    handleExit(socket);
  });
});

function handleExit(socket) {
  Object.keys(rooms).forEach(roomName => {
    const room = rooms[roomName];
    if (room.players.includes(socket.id)) {
      room.players = room.players.filter(id => id !== socket.id);
      delete room.playerData[socket.id];

      socket.leave(roomName);

      if (room.players.length === 0) {
        if (room.timerInterval) clearInterval(room.timerInterval);
        delete rooms[roomName];
      } else {
        // 방장이 나갔으면 다음 사람에게 방장 위임
        if (room.hostId === socket.id) {
          room.hostId = room.players[0];
          if(room.playerData[room.hostId]) room.playerData[room.hostId].isHost = true;
        }
        
        checkGameOver(roomName);
        
        if (room.turnIndex >= room.players.length) room.turnIndex = 0;
        io.to(roomName).emit('gameStatus', {
          currentWord: room.currentWord,
          playersInfo: room.players.map(id => room.playerData[id]),
          currentPlayerTurn: room.players[room.turnIndex],
          isPlaying: room.isPlaying,
          hostId: room.hostId
        });
      }
      broadcastRoomList();
    }
  });
}

const PORT = process.env.PORT || 3000;
http.listen(PORT, () => { console.log(`서버 작동 중: 포트 ${PORT}`); });