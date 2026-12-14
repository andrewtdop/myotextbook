# MYOTextbook

**Make Your Own Textbook** - A web-based platform for creating, managing, and exporting custom textbooks from various content sources.

## Overview

MYOTextbook allows educators and researchers to compile content from multiple sources (websites, PDFs, Word documents, Wikipedia articles, images) into professionally formatted textbooks. Export your projects as PDF or EPUB files with automatic page numbering, table of contents, and proper attribution.

## Features

- **Multi-Source Content**: Combine URLs, Wikipedia articles, uploaded files, and images
- **Website Caching**: Save snapshots of web content to preserve current versions
- **Drag-and-Drop Ordering**: Easily rearrange content items
- **Export Formats**: Generate PDF, EPUB, or Markdown files, named after the project
- **One Continuous Book**: Appended PDFs are listed in the table of contents and carry the book's page numbers
- **Project Export and Import** (admins): Move a project, with its files and saved pages, into another project or site
- **Copyright Confirmation**: Creating, copying, or importing a project requires confirming the copyright statement; who confirmed and when is stored with the project
- **Version Control**: Track changes and create copies of projects
- **Collaboration**: Share projects with other users
- **User Management**: Admin controls for user access and permissions
- **Access Request System**: Automated workflow for new user registration

## Prerequisites

- **Node.js** 24 LTS (22.22.2+ also works)
- **Pandoc** 3 or later (document conversion; 2.x works with plainer figures)
- **Tectonic** or **XeLaTeX** (PDF output)
- **Poppler** (reads uploaded PDFs) and **qpdf** (prepares them for the book)
- **ImageMagick** and **librsvg** (convert WebP, AVIF, GIF, and SVG pictures)
- **Mailgun Account** (optional, for email notifications)

### Installing System Dependencies

**macOS:**
```bash
brew install pandoc tectonic poppler qpdf imagemagick librsvg
```

**Ubuntu/Debian:**
```bash
sudo apt-get install pandoc poppler-utils qpdf imagemagick librsvg2-bin
```
Install Tectonic from https://tectonic-typesetting.github.io/ (or `texlive-xetex`). If `pandoc --version`
reports 2.x, install a current release from https://github.com/jgm/pandoc/releases.

**Windows:**
- Download Pandoc from https://pandoc.org/installing.html
- Download poppler from https://github.com/oschwartz10612/poppler-windows/releases/

## Installation

1. **Clone the repository:**
```bash
git clone https://github.com/yourusername/myotextbook.git
cd myotextbook
```

2. **Install Node.js dependencies:**
```bash
npm install
```

3. **Create environment configuration:**
```bash
cp .env.example .env
```

4. **Edit `.env` file with your configuration:**
```env
# Required: Session secret for secure sessions
SESSION_SECRET=your-random-secret-string-here

# Required in production: public URL (used in emailed password links)
PUBLIC_BASE_URL=https://yourdomain.com

# First run only: creates the first admin account
BOOTSTRAP_ADMIN_USERNAME=admin@yourdomain.com
BOOTSTRAP_ADMIN_PASSWORD=a-long-passphrase-of-12+-characters

# Optional: Mailgun configuration for email notifications
MAILGUN_API_KEY=your-mailgun-api-key
MAILGUN_DOMAIN=mg.yourdomain.com

# Optional: Custom data directory (defaults to ./data)
# MYOT_DATA_DIR=/path/to/data/directory
```

5. **Start the server** (builds the CSS, then starts):
```bash
npm start
```

The application will be available at `http://localhost:8080`

## Initial Setup

### Creating the First Admin User

On first run, the database is created automatically. If no admin exists, the server creates one from
`BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` in `.env` (password: at least 12 characters).
After the first start, **remove `BOOTSTRAP_ADMIN_PASSWORD` from `.env`**.

### Password Security

- Passwords are hashed with scrypt (Node's built-in crypto); plaintext passwords from older
  databases are hashed automatically on startup. **Back up `data/db.sqlite` before upgrading**;
  the migration can't be undone.
- Minimum 12 characters; common passwords and passwords containing the username are rejected.
- Users who forget their password use "Forgot password?" on the login dialog to get a 30-minute,
  single-use reset link. Changing or resetting a password signs out the user's other sessions.
- Login is rate limited per IP and per account; the access-request, forgot-password, fetch and
  export endpoints are also rate limited.

### Web Fetching (MYOTextBot)

The server fetches pages as `MYOTextBot` with an honest User-Agent linking to `/bot.html`. It reads
`robots.txt` and honours `Crawl-delay`, sends one request at a time per host (1s apart by default),
backs off on HTTP 429/503, revalidates with ETag/Last-Modified, and does not try to get past bot
challenges. With `ROBOTS_POLICY=warn` (default) disallowed pages are still fetched but the user is
warned; set `ROBOTS_POLICY=block` to refuse them. Requests to private/internal network addresses are
blocked (SSRF protection).

## Configuration

### Email Notifications (Optional)

To enable email notifications for the access request system:

1. Sign up for a Mailgun account at https://www.mailgun.com/
2. Verify your domain or use the Mailgun sandbox domain
3. Get your API key from the Mailgun dashboard
4. Add credentials to `.env`:
```env
MAILGUN_API_KEY=your-api-key-here
MAILGUN_DOMAIN=mg.yourdomain.com
```

5. Update the admin email in `server.js`:
```javascript
const ADMIN_EMAIL = 'your-email@yourdomain.com';
```

Without Mailgun configuration, the system will log email content to the console instead.

### Data Directory

By default, data is stored in `./data/`. To use a different location (e.g., to avoid cloud sync):

```env
MYOT_DATA_DIR=/path/to/custom/data/directory
```

The data directory contains:
- `db.sqlite` - SQLite database
- `uploads/` - User-uploaded files
- `exports/` - Generated PDF/EPUB files
- `tmp/` - Temporary build files

## Project Structure

```
myotextbook/
├── server.js              # Main server file
├── package.json           # Node.js dependencies
├── .env                   # Environment configuration (create from .env.example)
├── lib/                   # Server modules
│   ├── exporter.js       # PDF/EPUB/Markdown export pipeline
│   ├── ast.js            # Cleans and assembles content as Pandoc's document tree
│   ├── html.js           # Extracts article content from web pages
│   ├── pdf.js, images.js # Uploaded PDFs and pictures
│   ├── projectBundle.js  # Project export and import (.zip)
│   ├── fetcher.js        # Polite web fetching
│   └── tools.js          # Runs command-line tools
├── src/styles.css         # Tailwind entry point; the UCO colors are defined here
├── test/                  # Automated tests (npm test)
├── public/                # Frontend files
│   ├── index.html         # Main HTML
│   ├── app.js            # Frontend JavaScript
│   └── progress.js       # Export progress modal
├── data/                  # Data directory (created automatically)
│   ├── db.sqlite         # SQLite database
│   ├── uploads/          # Uploaded files
│   ├── exports/          # Generated exports
│   └── tmp/              # Temporary files
└── ACCESS_REQUEST_GUIDE.md # Access request system documentation
```

## Database Schema

The SQLite database includes the following tables:

- **users** - User accounts and authentication
- **projects** - Textbook projects
- **items** - Content items within projects
- **version_log** - Project version history
- **comments** - Project comments and notes
- **access_requests** - Pending user access requests

## User Management

### Adding Users

**As an Admin:**
1. Click "Add User" button in the header
2. Fill out user information
3. Create single users or bulk upload via CSV

**CSV Format for Bulk Upload:**
```csv
username,password,first_name,last_name,affiliation,email,is_admin
user1@example.com,,John,Doe,University A,user1@example.com,0
user2@example.com,,Jane,Smith,University B,user2@example.com,0
```
Leave `password` blank to email each user a link to choose their own (recommended).

### Access Request System

Users can request access without admin intervention:
1. User clicks "Profile" → "Request Access"
2. Admin receives email notification
3. Admin approves/declines in Profile page
4. User receives an email with a link to choose their password (if approved)

See `ACCESS_REQUEST_GUIDE.md` for detailed workflow.

## Deployment

### Production Considerations

1. **Use a process manager** (PM2, systemd, etc.):
```bash
npm install -g pm2
pm2 start server.js --name myotextbook
pm2 save
pm2 startup
```

2. **Set up reverse proxy** (nginx, Apache):
```nginx
server {
    listen 80;
    server_name yourdomain.com;
    
    location / {
        proxy_pass http://localhost:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}
```

3. **Enable HTTPS** with Let's Encrypt:
```bash
sudo certbot --nginx -d yourdomain.com
```

4. **Configure firewall**:
```bash
sudo ufw allow 80
sudo ufw allow 443
sudo ufw enable
```

5. **Set production environment variables**:
```env
SESSION_SECRET=generate-a-long-random-secret
PUBLIC_BASE_URL=https://yourdomain.com
NODE_ENV=production
```
The server refuses to start in production without `SESSION_SECRET`. Keep `proxy_set_header Host $host;`
in nginx: state-changing API requests must come from the site's own origin.

6. **Regular backups** of `data/db.sqlite` and `data/uploads/`

## Troubleshooting

### Pandoc not found
```
Error: Pandoc command failed
```
**Solution:** Install pandoc with your package manager (brew, apt-get, etc.)

### PDF page counting fails
```
Warning: Could not determine page count
```
**Solution:** Install poppler-utils (includes pdfinfo)

### Email not sending
**Solution:** Check Mailgun configuration in `.env` and verify API key is valid

### Database locked errors
**Solution:** Ensure only one server instance is running. Check for crashed processes:
```bash
pkill -f "node.*server.js"
```

### iCloud sync issues
**Solution:** Set `MYOT_DATA_DIR` to a non-iCloud location:
```env
MYOT_DATA_DIR=/usr/local/var/myotextbook
```

## Development

### Running in Development Mode

```bash
# Install dependencies
npm install

# Build CSS and run with auto-restart on changes (node --watch)
npm run dev

# Rebuild CSS on template changes (separate terminal)
npm run watch:css

# Run tests
npm test
```

### API Endpoints

Key endpoints for integration:

- `POST /api/auth/login` - User authentication
- `GET /api/projects` - List projects
- `POST /api/projects` - Create project (requires `copyrightAck: true`, as do copy and import)
- `GET /api/projects/:id` - Get project details
- `POST /api/projects/:id/export` - Export as PDF, EPUB, or Markdown
- `GET /api/projects/:id/bundle` - Download the project itself as a .zip (admin)
- `POST /api/projects/import` - Import a project .zip (admin)
- `POST /api/access-request` - Submit access request

See source code for complete API documentation.

## Support

For issues, questions, or contributions:
- GitHub Issues: myotextbook/issues
- Email: andrew@andrewvarsanyi.com

## License

Copyright (C) 2025-2026 Andrew Varsanyi

MYOTextbook is free software under the GNU General Public License, version 3 or (at your option) any
later version. See [LICENSE](LICENSE). The license covers the software, not the materials users
collect with it; users are responsible for respecting the copyright of those materials.

## Credits

Built with:
- Express.js - Web framework
- better-sqlite3 - Database
- Pandoc - Document conversion
- JSDOM & Readability - Content extraction
- Tailwind CSS - Frontend styling
- SortableJS - Drag-and-drop interface
- Mailgun - Email notifications
