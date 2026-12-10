To the Skies! - online version
==============================
Folder layout (lib/, assets/ and textures/ are the same folders you already have):

  server.js
  package.json
  To_the_Skies_3D.html          (the game and start page)
  To_the_Skies_tutorial.html
  lib/three/...                 (from lib.zip)
  assets/*.glb
  textures/grass.png, sea.png
  sounds/*.wav                  (click, flying, gunfire, cannonfire, bomb, aa, destroyed)

Run:
  npm install        (once; installs the "ws" WebSocket package)
  npm start          (listens on port 3000, or the PORT environment variable)

Then open http://localhost:3000/ in two browsers (or two computers on the network).
On a host such as Render or Railway, use "npm install" as the build command and "npm start" as the start command.
