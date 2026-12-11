'use strict';

// Broadcast a booth state change to everyone viewing that expo's floor plan.
const emitBoothChanged = (io, booth) => {
  if (!io || !booth) return;
  io.of('/booths').to(`expo:${booth.expoId}`).emit('booth:state_changed', {
    boothId: String(booth._id),
    _id: String(booth._id),
    expoId: String(booth.expoId),
    boothNumber: booth.boothNumber,
    status: booth.status,
    assignedTo: booth.assignedTo ? String(booth.assignedTo) : null,
    updatedAt: new Date().toISOString(),
  });
};

module.exports = { emitBoothChanged };
