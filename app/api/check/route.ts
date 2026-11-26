import { NextResponse } from 'next/server'
import mongoose from 'mongoose'
import connectDB from '@/lib/db'

/**
 * GET /api/check
 * Returns whether MongoDB is reachable. No auth required.
 */
export async function GET() {
  try {
    await connectDB()
    const db = mongoose.connection.db
    if (!db) {
      return NextResponse.json(
        { ok: false, db: 'disconnected', message: 'No database handle' },
        { status: 503 }
      )
    }
    await db.admin().command({ ping: 1 })
    return NextResponse.json({ ok: true, db: 'connected' })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    return NextResponse.json(
      { ok: false, db: 'disconnected', message },
      { status: 503 }
    )
  }
}
