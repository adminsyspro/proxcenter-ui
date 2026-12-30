type ImageSource = { volumeId: unknown; sourceConnectionId: unknown; sourceNode: unknown; extraLocations: unknown }

/** A custom image without the clusters, nodes and volumes it is stored on. */
export function withoutImageSource<T extends ImageSource>(image: T): Omit<T, keyof ImageSource> {
  const { volumeId: _volume, sourceConnectionId: _connection, sourceNode: _node, extraLocations: _locations, ...shown } = image

  return shown
}
