import { NextRequest, NextResponse } from 'next/server'
import connectDB from '@/lib/db'
import Booking from '@/lib/models/Booking'
import Train from '@/lib/models/Train'
import Notification from '@/lib/models/Notification'
import { getUserFromRequest } from '@/lib/auth'

type SeatType = 'normal' | 'vip' | 'tatkal'

async function assignSeatForBooking(bookingId: string, forcedSeatType?: SeatType) {
  const booking = await Booking.findById(bookingId)
  if (!booking) return { error: 'Booking not found', status: 404 as const }
  if (booking.status === 'cancelled') return { error: 'Cannot approve a cancelled booking', status: 400 as const }
  if (booking.status === 'confirmed') return { booking }

  const journeyDateObj = new Date(booking.journeyDate)
  journeyDateObj.setHours(0, 0, 0, 0)
  const dateEnd = new Date(journeyDateObj)
  dateEnd.setHours(23, 59, 59, 999)

  const train = await Train.findById(booking.trainId)
  if (!train) return { error: 'Train not found', status: 404 as const }

  const requestedType: SeatType =
    forcedSeatType ||
    (booking.requestedSeatType === 'vip' || booking.requestedSeatType === 'tatkal' ? booking.requestedSeatType : 'normal')
  const seatConfig = train.seatConfig || {
    normalSeats: Number(train.totalSeats || 0),
    vipSeats: 0,
    tatkalSeats: 0,
  }
  const quotaLimits: Record<SeatType, number> = {
    normal: Number(seatConfig.normalSeats || 0),
    vip: Number(seatConfig.vipSeats || 0),
    tatkal: Number(seatConfig.tatkalSeats || 0),
  }

  const confirmedByTypeAgg = await Booking.aggregate([
    {
      $match: {
        trainId: train._id,
        journeyDate: { $gte: journeyDateObj, $lte: dateEnd },
        status: 'confirmed',
      },
    },
    { $unwind: '$passengerDetails' },
    { $group: { _id: '$allocatedSeatType', total: { $sum: 1 } } },
  ])
  const confirmedByType = confirmedByTypeAgg.reduce(
    (acc: Record<string, number>, row: { _id?: string; total?: number }) => {
      const key = row._id || 'normal'
      acc[key] = row.total || 0
      return acc
    },
    {}
  )

  const passengerCount = booking.passengerDetails?.length || 1
  const availableInQuota = Math.max(0, quotaLimits[requestedType] - (confirmedByType[requestedType] || 0))
  if (availableInQuota < passengerCount) {
    if (requestedType === 'vip') {
      return { error: '0 VIP seats, sorry admin', status: 400 as const }
    }
    return { error: `Not enough ${requestedType.toUpperCase()} seats to approve this booking`, status: 400 as const }
  }

  const getCoachAndSeat = (seatIndex: number, qType: SeatType): { coach: string; seat: string } => {
    const prefixes: Record<SeatType, string> = { normal: 'N', vip: 'V', tatkal: 'T' }
    return { coach: prefixes[qType], seat: String(seatIndex + 1) }
  }

  const bookedCountInQuota = confirmedByType[requestedType] || 0
  const first = getCoachAndSeat(bookedCountInQuota, requestedType)
  booking.coach = first.coach
  booking.seatNumber =
    passengerCount === 1 ? first.seat : `${first.seat}-${getCoachAndSeat(bookedCountInQuota + passengerCount - 1, requestedType).seat}`
  booking.status = 'confirmed'
  booking.waitlistPosition = undefined
  booking.allocatedSeatType = requestedType
  await booking.save()

  await Notification.create({
    userId: booking.userId,
    message: `Good news! Your booking ${booking.pnr} is now confirmed.`,
    type: 'booking',
    relatedId: booking._id,
  })

  return { booking }
}

async function resequenceWaitlist(trainId: unknown, journeyDate: Date) {
  const dateStart = new Date(journeyDate)
  dateStart.setHours(0, 0, 0, 0)
  const dateEnd = new Date(journeyDate)
  dateEnd.setHours(23, 59, 59, 999)
  const waiting = await Booking.find({
    trainId,
    journeyDate: { $gte: dateStart, $lte: dateEnd },
    status: 'waiting',
  })
    .sort({ createdAt: 1 })
    .select('_id')
  for (let i = 0; i < waiting.length; i += 1) {
    await Booking.findByIdAndUpdate(waiting[i]._id, { waitlistPosition: i + 1 })
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const payload = getUserFromRequest(req)
    if (!payload) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id } = await params
    await connectDB()

    const booking = await Booking.findById(id)
      .populate('trainId')
      .populate('userId', 'name email phone')
      .lean()

    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
    }
    const ownerId = booking.userId && typeof booking.userId === 'object' && '_id' in (booking.userId as object)
      ? String((booking.userId as { _id: unknown })._id)
      : String(booking.userId ?? '')
    if (payload.role !== 'admin' && ownerId !== payload.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    return NextResponse.json({ booking })
  } catch (err) {
    console.error('Booking GET error:', err)
    return NextResponse.json({ error: 'Server error' }, { status: 500 })
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const payload = getUserFromRequest(req)
    if (!payload) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id } = await params
    await connectDB()

    const booking = await Booking.findById(id)
    if (!booking) {
      return NextResponse.json({ error: 'Booking not found' }, { status: 404 })
    }
    if (payload.role !== 'admin' && booking.userId.toString() !== payload.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    if (booking.status === 'cancelled') {
      return NextResponse.json({ error: 'Already cancelled' }, { status: 400 })
    }

    const wasConfirmed = booking.status === 'confirmed'
    booking.status = 'cancelled'
    await booking.save()

    if (wasConfirmed && booking.seatNumber) {
      await Train.findByIdAndUpdate(booking.trainId, {
        $inc: { availableSeats: booking.passengerDetails?.length || 1 },
      })
    }

    await Notification.create({
      userId: booking.userId,
      message: `Booking ${booking.pnr} has been cancelled. Refund will be processed as per policy.`,
      type: 'cancellation',
      relatedId: booking._id,
    })

    if (wasConfirmed) {
      const promoted = await Booking.findOne({
        trainId: booking.trainId,
        journeyDate: {
          $gte: new Date(new Date(booking.journeyDate).setHours(0, 0, 0, 0)),
          $lte: new Date(new Date(booking.journeyDate).setHours(23, 59, 59, 999)),
        },
        status: 'waiting',
        requestedSeatType: booking.allocatedSeatType || 'normal',
      }).sort({ createdAt: 1 })

      if (promoted) {
        await assignSeatForBooking(String(promoted._id), (booking.allocatedSeatType as SeatType) || 'normal')
      }
      await resequenceWaitlist(booking.trainId, new Date(booking.journeyDate))
    }

    return NextResponse.json({ message: 'Booking cancelled', booking })
  } catch (err) {
    console.error('Booking DELETE error:', err)
    return NextResponse.json({ error: 'Server error' }, { status: 500 })
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const payload = getUserFromRequest(req)
    if (!payload) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (payload.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const { id } = await params
    const body = await req.json().catch(() => ({}))
    const requestedSeatType: SeatType | undefined =
      body?.seatType === 'vip' || body?.seatType === 'tatkal' || body?.seatType === 'normal' ? body.seatType : undefined
    await connectDB()
    const result = await assignSeatForBooking(id, requestedSeatType)
    if ('error' in result) {
      return NextResponse.json({ error: result.error }, { status: result.status })
    }
    return NextResponse.json({ message: 'Booking approved', booking: result.booking })
  } catch (err) {
    console.error('Booking PATCH error:', err)
    return NextResponse.json({ error: 'Server error' }, { status: 500 })
  }
}
