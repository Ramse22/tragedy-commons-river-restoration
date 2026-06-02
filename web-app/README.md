# Tragédie des Communs — Web App

Application web multijoueur remplaçant oTree pour le jeu sérieux **Tragédie des Communs : Restauration du cours d'eau**.

## Stack

| Couche | Technologie |
|--------|-------------|
| Backend | Node.js + Express + Socket.IO |
| Temps réel | WebSockets (Socket.IO) |
| Base de données | SQLite via `better-sqlite3` |
| Frontend | HTML / CSS / JS vanilla |
| Visualisation | Chart.js 4.4.1 (CDN) |

## Prérequis

- **Node.js ≥ 18** ([nodejs.org](https://nodejs.org))
- npm (inclus avec Node.js)

## Installation

```bash
cd web-app
npm install
```

## Démarrage

```bash
npm start
# ou en développement (rechargement automatique, Node ≥ 18.11) :
npm run dev
```

L'application est accessible sur **http://localhost:3000** (ou le port défini par `$PORT`).

## Mécanique du jeu

### Paramètres

| Paramètre | Valeur |
|-----------|--------|
| Budget de départ | 50 UM |
| Contribution min/max | 0 – 10 UM |
| Nombre de tours | 5 |
| Minimum taxe | 4 UM |
| Amende si taxe non respectée | 4 UM |

### Niveaux écologiques

| Niveau | Condition (sur contribution totale du groupe) | Bonus/Malus |
|--------|-----------------------------------------------|-------------|
| 0 — Effondrement | < 30 % du max | −7 UM |
| 1 — Dégradation | 30 – 50 % du max | −4 UM |
| 2 — Stabilité | 50 – 70 % du max | 0 UM |
| 3 — Amélioration | 70 – 90 % du max | +5 UM |
| 4 — Fort rétablissement | ≥ 90 % du max | +7 UM |

Où `max = 10 × nombre de joueurs actifs`.

### Déroulement des tours

| Tour | Phases |
|------|--------|
| 1, 2 | Contribution → Résultats |
| 3 | Discussion (chat) → Contribution → Résultats |
| 4 | Vote sur taxe → Contribution → Résultats |
| 5 | Vote (si R4 refusé) → Contribution → Résultats → **Résultats finaux** |

## Fonctionnalités

- **Lobby multi-salles** : code de salle à 6 caractères, plusieurs sessions simultanées
- **Facilitateur** : crée la salle, démarre la partie, peut forcer l'avancement de la discussion et expulser des joueurs
- **Temps réel** : synchronisation WebSocket — la partie avance automatiquement quand tous ont soumis
- **Reconnexion** : un joueur qui se déconnecte peut rejoindre avec son `playerId` stocké en localStorage
- **Export CSV** : le facilitateur peut télécharger les données complètes en fin de partie
- **Courbe de Lorenz + Indice de Gini** : visualisation des inégalités de richesse en fin de partie
- **Déploiement** : application Node.js standard, compatible PM2, Gunicorn-style via `PORT` env var

## Déploiement (production)

```bash
# Avec PM2
npm install -g pm2
pm2 start server.js --name tragedie-des-communs
pm2 save

# Variables d'environnement
PORT=8080 node server.js
```

### Nginx (reverse proxy)

```nginx
server {
    listen 80;
    server_name votre-domaine.fr;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```

> **Important** : Les en-têtes `Upgrade` et `Connection` sont nécessaires pour que les WebSockets fonctionnent derrière nginx.

## Structure des fichiers

```
web-app/
├── server.js           # Serveur Express + Socket.IO + logique de jeu + SQLite
├── package.json
├── game.db             # Base de données SQLite (créée automatiquement)
└── public/
    ├── index.html      # Page d'accueil — créer/rejoindre une salle
    ├── room.html       # Salle d'attente
    ├── game.html       # Interface de jeu principale
    ├── css/
    │   └── style.css
    └── js/
        ├── lobby.js    # Logique index.html
        ├── room.js     # Logique room.html
        └── game.js     # Logique game.html (toutes les phases)
```

## Comparaison avec oTree

| Fonctionnalité | oTree | Cette app |
|---|---|---|
| Temps réel | Polling | WebSockets (Socket.IO) |
| Lobby dynamique | Session admin uniquement | Self-service, codes de salle |
| Déploiement | Django + WSGI complexe | `node server.js` |
| Multi-sessions simultanées | Oui (admin) | Oui (self-service) |
| Export CSV | Via admin oTree | Bouton facilitateur in-game |
| Reconnexion | Partielle | Complète via localStorage |

## Crédits

Conception du jeu : Klervia Gallois  
Implémentation oTree originale : Marion Rosec  
Réécriture web : Claude Code
