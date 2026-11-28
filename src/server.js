
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const swaggerUi = require('swagger-ui-express');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 8080;
const BASE_URL = process.env.BASE_URL || 'http://localhost:8080';

app.set('case sensitive routing', true);

const reservedCodes = ['api', 'docs', 'health'];

// Swagger UI
const openapi = YAML.parse(
    fs.readFileSync(
        path.join(__dirname, '../openapi.yaml'),
        'utf8'
    )
);

app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi));

// Validation functions
function isValidCode(code) {
    return typeof code === 'string' &&
        /^[a-zA-Z0-9_-]{3,20}$/.test(code);
}

function isValidUrl(value) {
    if (typeof value !== 'string' ||
        !/^https?:\/\//.test(value) ||
        /\s/.test(value)) {
        return false;
    }

    try {
        const url = new URL(value);

        return ['http:', 'https:'].includes(url.protocol) &&
            Boolean(url.hostname);
    } catch {
        return false;
    }
}

function generateCode() {
    return crypto.randomBytes(5)
        .toString('base64url')
        .slice(0, 6);
}

function formatLink(row) {
    return {
        code: row.code,
        originalUrl: row.original_url,
        shortUrl: `${BASE_URL}/${row.code}`,
        createdAt: row.created_at,
        clicks: row.clicks
    };
}

function sendError(res, status, message) {
    return res.status(status).json({
        error: message
    });
}

function requireJson(req, res, next) {
    if (!req.is('application/json')) {
        return sendError(
            res,
            415,
            'Content-Type must be application/json'
        );
    }

    next();
}

const parseJson = express.json({ limit: Infinity });

function isValidBody(body, allowedFields) {
    return body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        Object.keys(body).every(
            key => allowedFields.includes(key)
        );
}

// Health check
app.get('/health', async (req, res) => {
    try {
        await db.one('SELECT 1 AS result');

        res.status(200).json({
            status: 'ok',
            database: 'connected'
        });
    } catch (error) {
        res.status(503).json({
            status: 'error',
            database: 'disconnected'
        });
    }
});

// Create a short link
app.post('/api/links', requireJson, parseJson, async (req, res) => {
    const body = req.body;

    if (!isValidBody(body, ['originalUrl', 'alias'])) {
        return sendError(res, 400, 'Invalid input data');
    }

    const { originalUrl, alias } = body;

    if (!isValidUrl(originalUrl)) {
        return sendError(res, 400, 'Invalid original URL');
    }

    if (alias !== undefined) {
        if (!isValidCode(alias) ||
            reservedCodes.includes(alias)) {
            return sendError(res, 400, 'Invalid alias');
        }
    }

    const attempts = alias === undefined ? 10 : 1;

    for (let i = 0; i < attempts; i++) {
        const code = alias === undefined
            ? generateCode()
            : alias;

        if (reservedCodes.includes(code)) {
            continue;
        }

        const row = await db.oneOrNone(
            `INSERT INTO links (code, original_url)
             VALUES ($1, $2)
             ON CONFLICT (code) DO NOTHING
             RETURNING *`,
            [code, originalUrl]
        );

        if (row) {
            return res
                .status(201)
                .location(`/api/links/${code}`)
                .json(formatLink(row));
        }

        if (alias !== undefined) {
            return sendError(res, 409, 'Alias already exists');
        }
    }

    return sendError(res, 500, 'Internal server error');
});

// Get all links
app.get('/api/links', async (req, res) => {
    const rows = await db.any(
        'SELECT * FROM links ORDER BY created_at DESC'
    );

    res.status(200).json(rows.map(formatLink));
});

// Get one link
app.get('/api/links/:code', async (req, res) => {
    const { code } = req.params;

    if (!isValidCode(code)) {
        return sendError(res, 400, 'Invalid short code');
    }

    const row = await db.oneOrNone(
        'SELECT * FROM links WHERE code = $1',
        [code]
    );

    if (!row) {
        return sendError(res, 404, 'Link not found');
    }

    res.status(200).json(formatLink(row));
});

// Update original URL
app.patch('/api/links/:code', requireJson, parseJson, async (req, res) => {
    const { code } = req.params;

    if (!isValidCode(code)) {
        return sendError(res, 400, 'Invalid short code');
    }

    if (!isValidBody(req.body, ['originalUrl']) ||
        !isValidUrl(req.body.originalUrl)) {
        return sendError(res, 400, 'Invalid original URL');
    }

    const row = await db.oneOrNone(
        `UPDATE links
         SET original_url = $1
         WHERE code = $2
         RETURNING *`,
        [req.body.originalUrl, code]
    );

    if (!row) {
        return sendError(res, 404, 'Link not found');
    }

    res.status(200).json(formatLink(row));
});

// Delete a link
app.delete('/api/links/:code', async (req, res) => {
    const { code } = req.params;

    if (!isValidCode(code)) {
        return sendError(res, 400, 'Invalid short code');
    }

    const result = await db.result(
        'DELETE FROM links WHERE code = $1',
        [code]
    );

    if (result.rowCount === 0) {
        return sendError(res, 404, 'Link not found');
    }

    res.status(204).end();
});

// Redirect and count clicks
app.get('/:code', async (req, res) => {
    const { code } = req.params;

    if (!isValidCode(code)) {
        return sendError(res, 400, 'Invalid short code');
    }

    const row = await db.oneOrNone(
        `UPDATE links
         SET clicks = clicks + 1
         WHERE code = $1
         RETURNING original_url`,
        [code]
    );

    if (!row) {
        return sendError(res, 404, 'Link not found');
    }

    res.set('Cache-Control', 'no-store');
    res.status(302)
        .location(row.original_url)
        .end();
});

// Unknown routes
app.use((req, res) => {
    sendError(res, 404, 'Route not found');
});

// Centralized error handling
app.use((error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }

    if (error.type === 'entity.parse.failed' ||
        error instanceof URIError) {
        return sendError(res, 400, 'Invalid input data');
    }

    if (error.status === 415) {
        return sendError(
            res,
            415,
            'Unsupported media type'
        );
    }

    console.error(error);

    return sendError(res, 500, 'Internal server error');
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on port ${PORT}`);
    console.log(`Swagger UI: ${BASE_URL}/docs`);
});
