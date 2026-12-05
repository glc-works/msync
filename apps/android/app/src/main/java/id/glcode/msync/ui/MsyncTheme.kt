package id.glcode.msync.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val MsyncDarkColors = darkColorScheme(
    primary = Color(0xFF38BDF8),
    onPrimary = Color(0xFF062030),
    secondary = Color(0xFF818CF8),
    background = Color(0xFF0F131D),
    surface = Color(0xFF161B28),
    surfaceVariant = Color(0xFF1F2738),
    onBackground = Color(0xFFE6EDF6),
    onSurface = Color(0xFFE6EDF6),
    onSurfaceVariant = Color(0xFF9BA7BC),
    error = Color(0xFFF87171),
)

private val MsyncLightColors = lightColorScheme(
    primary = Color(0xFF0284C7),
    onPrimary = Color.White,
    secondary = Color(0xFF4F46E5),
    background = Color(0xFFF6F7FB),
    surface = Color.White,
    surfaceVariant = Color(0xFFEAF0F7),
    onBackground = Color(0xFF101828),
    onSurface = Color(0xFF101828),
    onSurfaceVariant = Color(0xFF475467),
    error = Color(0xFFDC2626),
)

@Composable
fun MsyncTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    MaterialTheme(
        colorScheme = if (darkTheme) MsyncDarkColors else MsyncLightColors,
        content = content,
    )
}
