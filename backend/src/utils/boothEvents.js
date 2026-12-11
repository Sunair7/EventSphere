'use strict';

// Broadcast a booth state change to everyone viewing that expo's floor plan.
// expoId / assignedTo may be populated documents depending on the caller.
const idOf = (v) => (v && v._id ? v._id : v);

const emitBoothChanged = (io, booth) => {
  if (!io || !booth) return;
  const expoId = String(idOf(booth.expoId));
  io.of('/booths').to(`expo:${expoId}`).emit('booth:state_changed', {
    boothId: String(booth._id),
    _id: String(booth._id),
    expoId,
    boothNumber: booth.boothNumber,
    status: booth.status,
    assignedTo: booth.assignedTo ? String(idOf(booth.assignedTo)) : null,
    updatedAt: new Date().toISOString(),
  });
};

module.exports = { emitBoothChanged };
