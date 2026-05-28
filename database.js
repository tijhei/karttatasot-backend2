const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, 'karttatasot.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('Error opening database', err.message);
  } else {
    console.log('Connected to the SQLite database.');
    db.serialize(() => {
      // Create Explore Spots table
      db.run(`CREATE TABLE IF NOT EXISTS explore_spots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        subtitle TEXT,
        category TEXT,
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        color TEXT DEFAULT '#333333'
      )`);

      // Create Users table (for profile)
      db.run(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT,
        bio TEXT,
        saved_spots_count INTEGER DEFAULT 0,
        trips_count INTEGER DEFAULT 0,
        n_miles INTEGER DEFAULT 0
      )`);

      // Insert default user if not exists
      db.get('SELECT * FROM users WHERE id = 1', (err, row) => {
        if (!row) {
          db.run(`INSERT INTO users (name, bio, saved_spots_count, trips_count, n_miles) 
                  VALUES ('Kippari Jari', 'Exploring the archipelagos', 14, 3, 120)`);
        }
      });

      // Insert default explore spots if none exist
      db.get('SELECT COUNT(*) as count FROM explore_spots', (err, row) => {
        if (row && row.count === 0) {
          const defaultSpots = [
            ['Löyly', 'Hernesaari, Helsinki', 'Restaurant', 60.1495, 24.9295, '#FF9A9E'],
            ['Cafe Regatta', 'Töölö, Helsinki', 'Restaurant', 60.1804, 24.9126, '#FECFEF'],
            ['Mattolaituri', 'Helsinki', 'Restaurant', 60.1541, 24.9546, '#ffecd2'],
            ['Hietaniemi', 'Helsinki', 'Swimming', 60.1743, 24.9073, '#A18CD1'],
            ['Yyteri', 'Pori', 'Swimming', 61.5667, 21.5333, '#FBC2EB']
          ];
          const stmt = db.prepare('INSERT INTO explore_spots (title, subtitle, category, lat, lon, color) VALUES (?, ?, ?, ?, ?, ?)');
          defaultSpots.forEach(spot => stmt.run(spot));
          stmt.finalize();
        }
      });
    });
  }
});

module.exports = db;